const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const pdbOwner = require('./05-db-owner');
const runCtm = require('./06-run-ctm');
const getHeadless = require('./08-get-headless');
const recordRuntime = require('./14-record-runtime');
const loadMessages = require('./23-load-messages');
const recordLifecycle = require('./26-record-lifecycle');
const stateSync = require('./27-state-sync');
const resolveMemda = require('./31-resolve-memda');
const resumeLifecycle = require('./32-resume-lifecycle');
const fireResume = require('./33-fire-resume');
const apiResume = require('./34-api-resume');
const cachedSnapshot = require('./35-cached-snapshot');
const restoreIdentity = require('./45-restore-identity');
const heartbeatToken = require('./46-heartbeat-token');
const apiInstance = require('./48-api-instance');
const startDeferred = require('./54-start-deferred');
const { restoreDeferredTranscript } = require('../../lib/resume-rung-enrich');
const hostAdoptionMetrics = require('../../lib/host-adoption-metrics'); // recordRestoreRevive, shared with 57-pid-command.js's restore loop
// The
// trusted selector read, the owned launcher install and the selector pin (all no-ops for zero accounts).
const {
  readGithubLaunchSpecFields, runGithubBeforeDeferredRestore, markDeferredRestoreSpawning,
} = require('../../lib/github-launch-context');
const path = require('path');
// The bounded wait for npm's
// in-flight agent-CLI reinstall, plus the async presence check the replay short-circuit uses.
const agentCliUpdateWait = require('../../lib/agent-cli-update-wait');

// The handle that owns `source_archive_manifest` (its own domain -- lib/db-domain-tables.js). A
// manifest check handed a handle that cannot see that table reads "no row", which is exactly how the
// Refusal (`manifest_owned`) degrades into an `unavailable` verdict. Prefer the owning handle;
// fall back to the plain handle when dbFor is absent or the base file is not resident.
function _manifestOwningDb() {
  try {
    if (typeof S.dbModule.dbFor === 'function') {
      const handle = S.dbModule.dbFor('source_archive_manifest');
      if (handle) return handle;
    }
  } catch { /* expected: pre-flip or non-resident base -- the plain handle is the manifest holder */ }
  return S.dbModule.getDb();
}

// A prepare failure used
// to be visible ONLY as a telemetry row nobody on the box reads, so a refused Resume said "unknown
// error". This records the failure on the placeholder session (handleWake answers a later refusal
// with it) and writes ONE log line per session per 60 s naming the throw site (`hint`) and the
// swallowed cause's type -- never the error message or a stack. The map is pruned of entries older
// than the window on every touch, so it cannot grow past the sessions that failed in the last minute.
const RESTORE_PREPARE_FAILURE_LOG_INTERVAL_MS = 60000;
const _restorePrepareFailureLoggedAt = new Map();

function _recordDeferredRestorePrepareFailure(session, sessionId, code, error, source) {
  const at = Date.now();
  for (const [id, loggedAt] of _restorePrepareFailureLoggedAt) {
    if (at - loggedAt >= RESTORE_PREPARE_FAILURE_LOG_INTERVAL_MS) _restorePrepareFailureLoggedAt.delete(id);
  }
  session._lastRestoreFailure = {
    code,
    githubCode: String(error?.code || ''),
    message: 'Could not prepare the session launch: ' + String(error?.message || 'unknown error').slice(0, 160),
    at,
  };
  const last = _restorePrepareFailureLoggedAt.get(sessionId);
  if (last !== undefined && at - last < RESTORE_PREPARE_FAILURE_LOG_INTERVAL_MS) return;
  _restorePrepareFailureLoggedAt.set(sessionId, at);
  const hint = String(error?.hint || '');
  const causeType = String(error?.causeType || '');
  console.warn(`[restore] prepare-failed id=${String(sessionId).slice(0, 8)} code=${code} hint=${hint || '-'} causeType=${causeType || '-'} source=${source}`);
}
exports._recordDeferredRestorePrepareFailure = _recordDeferredRestorePrepareFailure;
exports._restorePrepareFailureLoggedAt = _restorePrepareFailureLoggedAt;

// The deferred-placeholder claim/release flag below never told the heartbeat
// spine anything changed, so a placeholder that got claimed (restore kicked off) or
// released (restore gave up/failed) never re-emitted its live-status verdict until some
// unrelated event happened to mark it dirty. Every write funnels through here so
// claim/release always pushes -- and a redundant write (same value twice) is a no-op, not
// a spurious heartbeat wake.
function _setDeferredRestoreStarting(session, value, reason = '') {
  if (!session) return false;
  const next = value === true;
  if (session._restoreStarting === next) return false;
  session._restoreStarting = next;
  // This is the release funnel -- the ~20 sites that bail after claiming a
  // placeholder pass a reason that used to be discarded. Record it on all three surfaces.
  if (next) session._lastRestoreSkip = null; // the claim ends any skip episode (the wire reads it)
  if (!next && reason) {
    session._lastRestoreSkip = { reason, at: Date.now() };
    try { wsOutbound.recordSessionDiagnostic(session.id, 'deferred-restore-skip', { reason }); }
    catch { /* expected: session diagnostics ring is not constructed in sliced unit harnesses */ }
    try { S._lifecycleDiagnostics.recordWakeSkip({ id: String(session.id || ''), provider: recordLifecycle._lifecycleProvider(session), reason: String(reason) }); }
    catch { /* expected: lifecycle diagnostics are not constructed in sliced unit harnesses */ }
  }
  heartbeatToken._markHeartbeatDirty(session);
  return true;
}

// This replay re-sends an existing record without going through markSessionResumeBlocked,
// so it writes the same diagnostic itself -- otherwise this card is unattributable. Always false.
function _replayDeferredResumeBlock(task, session, _blockedInfo) {
  wsOutbound.recordSessionDiagnostic(task.session_id, 'resume-blocked-set', S.resumeBlockSetDetails('deferred-restore-replay', _blockedInfo));
  S.sendResumeBlockedToClients(session.clients, S.resumeBlockedWire(task.session_id, _blockedInfo, { agentType: session.agentType, rungWire: S.resumeBlockedRungWire(_blockedInfo) }), wsOutbound._wsSend);
  return false;
}

// How long a
// `deterministic:false` block may sit before ANY source (automatic drains included) is allowed one
// re-attempt. Pinned here — one re-attempt per blocked session per window, not a periodic retry: the
// block's own record (33-fire-resume.js `blockedAt`) is the clock, and a still-broken cause simply
// re-blocks with a fresh record and a fresh window.
const NONDETERMINISTIC_BLOCK_TTL_MS = 6 * 60 * 60 * 1000;

// The explicit-wake
// re-attempt. The quarantine short-circuit above is about DETERMINISTIC failures, and a block that
// recorded `deterministic:false` is not one — it is a transient startup condition (the 2.1.326
// add-dir trust dialog stopped a restored session on a prompt) that an explicit wake may well clear.
// So a NON-deterministic block is cleared when the wake is explicit (the EM's `program-lane-resume`,
// the owner's Resume click, the resume-blocked card's own Retry) and the caller then CONTINUES into the
// ordinary restore — the backoff gate below still applies, so one EM call or one click is one attempt.
// Automatic sources (auto-resume drain, prewarm, snapshot, `program-event`) and every deterministic
// block replay exactly as before. "Explicit" is read through recordLifecycle._isExplicitWake, the ONE
// spelling of it: the raw EM source normalizes to 'attach' upstream, so the detailed wake forwards an
// `explicitWake` marker rather than relying on the normalized word.
// Returns true when the retry is taken (the block is cleared), false when the block must be replayed.
//
// A NON-deterministic block is ALSO retried — for ANY source, explicit or
// automatic — once it is older than NONDETERMINISTIC_BLOCK_TTL_MS. A non-deterministic block's cause
// can only change with the agent, its config, or time, and this is the TIME half; the agent/config
// half is the canary pass. That is at most one automatic re-attempt per blocked session per
// 6 h, and a persisting cause simply re-blocks with a fresh record — deliberately NOT the
// "retry-until-it-works" loop the anti-goals forbid (no blind periodic retry). A
// DETERMINISTIC block is never retried on expiry (anti-goal: no clearing of deterministic blocks).
function _retryNonDeterministicBlock(task, session, _blockedInfo, opts) {
  if (_blockedInfo.deterministic !== false) return false;
  // The record's own stamp (server/parts/33-fire-resume.js markSessionResumeBlocked: `blockedAt`).
  const blockedAt = Number(_blockedInfo.blockedAt) || 0;
  const expired = blockedAt > 0 && Date.now() - blockedAt >= NONDETERMINISTIC_BLOCK_TTL_MS;
  if (!expired && !recordLifecycle._isExplicitWake(opts)) return false;
  fireResume.clearSessionResumeBlocked(task.session_id);
  session._resumeBlocked = false;
  wsOutbound.recordSessionDiagnostic(task.session_id, 'resume-blocked-retried', {
    code: String(_blockedInfo.code || ''),
    source: String(opts.source || ''),
    reason: expired ? 'expired' : 'explicit',
  });
  return true;
}

// `existingClients` is captured BEFORE the async launch pipeline
// (runGithubBeforeDeferredRestore, the MCP-readiness waits, the storm-budget admission,
// `_destroySession` + `apiResume.handleCreate`), so a viewer that attaches to the deferred
// placeholder while that pipeline runs is missing from it: it lands in the placeholder's
// `session.clients` and, once handleCreate has swapped the live session in, in `restored.clients`.
// Iterating only the stale slice is what stranded such a viewer on the client's "Resuming - input
// paused / Synchronizing session..." cover for the whole e2e deadline
// (tests-e2e/remote-machine-box-restart-browser.test.js): nothing else ever re-sends this
// verdict, so its restore latch never cleared. The honest recipient set is therefore re-derived at
// SEND time. Order: the pre-pipeline clients first (unchanged frame order), then whoever joined
// during the window; deduped by identity so a client present in several lists is sent once.
// Module scope (NOT nested in the caller) so this does not spend `_startDeferredRestoreSessionNow`'s
// function-size budget; both helpers are pure functions of their arguments, so a bare vm sandbox that
// slices them (tests/terminal-bootstrap-deferred-serves-snapshot.test.js) resolves everything.
function _deferredRestoreStartedClients(prePipeline, placeholder, restored) {
  const recipients = [];
  const seen = new Set();
  for (const list of [prePipeline, placeholder && placeholder.clients, restored && restored.clients]) {
    if (!Array.isArray(list)) continue;
    for (const client of list) {
      if (!client || seen.has(client)) continue;
      seen.add(client);
      recipients.push(client);
    }
  }
  return recipients;
}

// The non-critical UI hydration that follows a restore reaching a live PTY: the interim cache for
// every recipient, then the ONE `session-restore-started` verdict (one spelling of the frame).
// Returns whether an interim cache frame was actually served (`session-restore-started.cached`).
// `sendFrame` / `sendSnapshot` are passed in (`wsOutbound._wsSend` / `cachedSnapshot.sendCachedSnapshot`
// at the call site) so this stays a pure function of its arguments.
function _announceDeferredRestoreStarted(recipients, restored, announceOpts, sendFrame, sendSnapshot) {
  const source = announceOpts.source || 'deferred-start';
  let cacheSent = false;
  for (const client of recipients) {
    if (!client || client.readyState !== 1) continue;
    cacheSent = sendSnapshot(client, restored, announceOpts.sessionId, announceOpts.cols, announceOpts.rows, source, {
      allowMismatched: true,
      allowDirty: true,
      scrollbackRows: announceOpts.scrollbackRows,
      clientRestoreSeq: announceOpts.clientRestoreSeq,
      restoreSource: `${source}-started-cache`,
    }) || cacheSent;
  }
  for (const client of recipients) {
    if (client && client.readyState === 1) {
      sendFrame(client, JSON.stringify({
        type: 'session-restore-started',
        id: announceOpts.sessionId,
        cached: cacheSent,
        // Scrollback chunks load asynchronously on the DB-owner worker now;
        // the count is not known synchronously. Hydration arrives via the
        // background feed regardless of this value.
        restoredChunks: 0,
        restoredChunksPending: true,
      }));
    }
  }
  return cacheSent;
}

// The deferred launch's transcript step. `resumePreflight.transcriptPath` is the `.bak`
// twin; the resume TARGET is the LIVE `<id>.jsonl` (lib/resume-target-path.js). The guarded `.bak`
// copy is attempted first; when it is refused (the manifest owns the live path) or the manifest
// lookup is unavailable, lib/resume-rung-enrich.js#restoreDeferredTranscript falls through to the
// archive ladder for the live path. Resolves { status, reason, rung }: the CALLER owns the session
// latch and the failure record -- only the transcript mechanics live here.
async function _restoreDeferredTranscriptForLaunch(task, launchPlanResult) {
  const resumePreflight = launchPlanResult.plan.resume.preflight;
  const { resolveResumeRungOffThread } = require('../../lib/resume-from-store-client');
  const transcript = await restoreDeferredTranscript({
    bakPath: resumePreflight.transcriptPath,
    ctmSessionId: task.session_id,
    agentSessionId: resumePreflight.resumeId || String(S.dbModule.getSessionIdentity(task.session_id)?.primaryAgent?.agent_session_id || ''),
    agentType: launchPlanResult.plan.agentType || S.detectAgentType(task.cmd),
    timeoutMs: 15000, // a deferred restore keeps the read pool busy; the route's 2 s default expires here
    // The live file is missing OR a metadata-only stub: the same guarded apply /attach uses
    // (fingerprint-checked, the stub kept as `.stub-*`).
    prepareRestoreBackups: (candidates) => S._mainTranscriptReads.prepareRestoreBackups(candidates, { requireAvailable: true }),
    // The manifest lives in its own domain: hand apply the handle that actually holds it.
    applyRestoreBak: (decision) => S.applyClaudeRestoreBakDecision(decision, { db: _manifestOwningDb() }),
    resolveRung: (input) => resolveResumeRungOffThread({ ...input, dbPath: S.dbModule.getDbPath(), trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT }),
    restore: fireResume._restoreTranscriptFromArchive,
    report: S.errorSink.report,
  });
  return { status: transcript.status, reason: transcript.reason, rung: transcript.rung || '' };
}

async function _startDeferredRestoreSessionNow(session, opts = {}) { if (session?._restoreTask?.type === 'dsh') return S.restoreDshSession(session, opts); // dsh has its own activation path -- it RESUMES the same ACP session (session/resume) instead of the PTY/coding restore pipeline below.
  if (S._ownerRecovery.admissionResult(session?.id, session?._restoreTask)) return false; if (!session?._restoreDeferred) return true;
  if (session._restoreStarting) {
    resumeLifecycle._promotePendingResumeStormAdmission(session, opts.source || 'attach');
    return false;
  }
  let task = session._restoreTask || {};
  // A placeholder with no durable task row can never be claimed. (The
  // `_restoreStarting` re-entry above records nothing -- the in-flight attempt owns the outcome.)
  if (!task.session_id) {
    recordLifecycle._noteWakeSkip(session, 'BackoffTaskMissingSessionId', {}, session.id);
    return false;
  }
  // Quarantine short-circuit. A session already marked resume_blocked (deterministic
  // prerequisite failure from a prior attempt — missing transcript/rollout, agent CLI
  // unresolvable) must never be re-driven by ANY of the auto-retry triggers that funnel through
  // here (background auto-resume drain, attach, the hidden-snapshot prewarm's
  // autoStartRestore, the synchronous keystroke path) — a missing file will not appear on the
  // next tick. Runs BEFORE the backoff gate so a blocked session never touches the backoff
  // attempt/cooldown counters (keeps its accounting separate from genuinely transient
  // failures). "Start fresh here" bypasses this by creating a brand-new session id — this exact
  // id stays quarantined until the deterministic cause changes or CTM restarts.
  const _blockedInfo = fireResume.getSessionResumeBlocked(task.session_id);
  // An `agent_cli_not_found` block is re-checked async; a CLI that is back clears it.
  if (_blockedInfo && !(await agentCliUpdateWait.revalidateAgentCliBlock({ blockedInfo: _blockedInfo, agentType: _blockedInfo.agentType || session.agentType || S.detectAgentType(task.cmd), sessionId: task.session_id, clear: (sid) => { fireResume.clearSessionResumeBlocked(sid); session._resumeBlocked = false; }, record: wsOutbound.recordSessionDiagnostic }))) { if (!_retryNonDeterministicBlock(task, session, _blockedInfo, opts)) return _replayDeferredResumeBlock(task, session, _blockedInfo); }
  if (task._codexLinkDeferred) {
    // The selected pair retained on the deferred task is passed straight back to
    // the linker, so a retry re-prepares the SAME canonical/alias pair through the exact
    // operation instead of falling back to cwd/creation-time discovery.
    const codexLink = await loadMessages._ensureCodexThreadLinkOffThread(task.session_id, 'deferred-restore-codex',
      { selectedIdentity: task._codexRestoreTarget || null });
    if (codexLink?.status === 'stale') {
      // Carry the linker's own conflict reason (lib/codex-restore-linker.js).
      recordLifecycle._noteWakeSkip(session, 'CodexLinkStale', { linkerReason: codexLink.reason || '' }, task.session_id);
      return false;
    }
    if (codexLink?.status === 'unavailable') {
      wsOutbound.recordSessionDiagnostic(task.session_id, 'codex-link-resolution-deferred', {
        source: String(opts.source || ''),
        reason: codexLink.reason || 'unavailable',
      });
      recordRuntime._recordRuntimeSessionLifecycle(session, 'degraded', {
        adapter: 'codex',
        reason: 'codex_link_unavailable',
        detail: codexLink.reason || 'Codex thread resolution is temporarily unavailable.',
        retryable: true,
      });
      // CodexLinkUnavailable: count the skip beside the existing records.
      recordLifecycle._noteWakeSkip(session, 'CodexLinkUnavailable', { linkerReason: codexLink.reason || '' }, task.session_id);
      return false;
    }
    if (codexLink?.blocked) {
      fireResume.markSessionResumeBlocked(task.session_id, {
        code: 'codex_thread_owned_by_other_ctm',
        message: 'The saved Codex thread is already attached to another CTM session.',
        agentType: 'codex',
      }, 'codex-thread-owned');
      recordRuntime._recordRuntimeSessionLifecycle(session, 'degraded', {
        adapter: 'codex',
        reason: 'codex_thread_owned_by_other_ctm',
        detail: 'The saved Codex thread is already attached to another CTM session.',
        retryable: false,
      });
      // CodexLinkBlocked: a hard block is still a skip of this activation.
      recordLifecycle._noteWakeSkip(session, 'CodexLinkBlocked', { linkerReason: codexLink.reason || '' }, task.session_id);
      return false;
    }
    if (codexLink?.agentSessionId) {
      // Accept only a target-consistent resolution before replacing launch args.
      const selectedTarget = task._codexRestoreTarget || null;
      const choice = S._codexLinkMatchesSelectedIdentity(codexLink, selectedTarget)
        ? S.resolveCodexLinkRestoreArgs(codexLink, S.getResumeSpec) : null;
      if (!choice && selectedTarget) {
        wsOutbound.recordSessionDiagnostic(task.session_id, 'codex-resolution-target-mismatch', {
          source: String(opts.source || ''),
          resolved_prefix: String(codexLink.agentSessionId || '').slice(0, 8),
        });
      }
      if (choice) {
        task.args = choice.args;
        session.args = choice.args;
        loadMessages._persistStartupTaskAgentResume(task.session_id, {
          agentType: 'codex',
          agentSessionId: choice.agentSessionId,
          resumeSessionId: choice.resumeSessionId,
          agentProjectDir: codexLink.rolloutPath
            ? path.dirname(codexLink.rolloutPath)
            : (task.agent_project_dir || task.claude_project_dir || ''),
          args: choice.args,
        });
      }
    }
    delete task._codexLinkDeferred;
  }
  const restoreReconciliation = require('../../lib/lead-model-restore-reconciliation');
  const restoreLaunchProjection = restoreReconciliation.projectDeferredRestoreLaunch({
    task, sessionLaunchContext: session._modelTransitionLaunchContext,
    sessionLaunchOverrides: session._launchEnvOverrides, options: opts,
  });
  if (restoreLaunchProjection.sourceRecoveryEnvironmentInvalid) {
    _setDeferredRestoreStarting(session, false, 'SourceRecoveryEnvironmentInvalid');
    // PRE-CLAIM -- the funnel call above is a no-op here (_restoreStarting is already
    // false), so record the skip directly; the funnel call stays (no control-flow change).
    recordLifecycle._noteWakeSkip(session, 'SourceRecoveryEnvironmentInvalid', {}, task.session_id);
    wsOutbound.recordSessionDiagnostic(task.session_id, 'source-recovery-environment-rejected', {
      reason: 'captured_source_environment_owner_mismatch',
    });
    return false;
  }
  task = restoreLaunchProjection.task;
  const launchStorageEnv = restoreLaunchProjection.env;
  if (opts.expectedProviderThreadId && Array.isArray(opts.launchArgsOverride)) session.args = [...task.args];
  const _restoreSource = String(opts.source || '');
  // An earlier change used to downgrade THIS SPECIFIC read to the 'batch'
  // lane for background auto-resume ("so a burst of background auto-resumes can never queue
  // ahead of a real click's own launch-metadata read"). Live evidence: `deferred-restore-
  // prepare-failed {"source":"auto-resume","message":"read-pool batch admission is paused:
  // readLaunchMetadata"}` — the batch lane can be PAUSED ENTIRELY under pressure (see
  // lib/read-pool-client.js _pauseBatch), so the downgrade turned a same-cost interactive read
  // into a hard failure that got attributed to the SESSION/agent, not to the lane it was placed
  // on. The lane now always follows the op's own registry-declared class (readLaunchMetadata is
  // 'interactive' in lib/read-pool-op-registry.js) regardless of launch origin — an
  // interactive-class op from auto-resume goes on the interactive lane, same as a user click.
  if (session._restoreStartTimer) {
    clearTimeout(session._restoreStartTimer);
    session._restoreStartTimer = null;
  }
  // A client-originated start wins and cancels any pending prepare-retry timer.
  if (session._prepareRetryTimer) { clearTimeout(session._prepareRetryTimer); session._prepareRetryTimer = null; }
  const suppliedLaunchPlan = opts.preparedLaunchPlan ?? null; // `??`, never `||` — only undefined/null are absent; falsy PRESENT values must reach the strict validator below
  const suppliedPlan = S._codingSessionGenerationRuntime.suppliedPlanGeneration(suppliedLaunchPlan, task.session_id); // Refused before the latch/budget claim below
  if (!suppliedPlan.ok) { wsOutbound.recordSessionDiagnostic(task.session_id, 'launch-plan-invalid', {}); resumeLifecycle._releaseResumeStormBudgetIfHeld(session); return false; }
  // Claim the placeholder before the first yield. Input can arrive while seed preparation is
  // in flight; it must append to this one transaction instead of starting a parallel restore.
  _setDeferredRestoreStarting(session, true, 'claim');
  // recordAttempt (in start(), above every caller) already bumped the count for THIS
  // attempt -- attempt >= 2 means a prior attempt existed, i.e. this is a server-initiated
  // retry (auto-resume drain or the backoff wait), never the first attempt (attach's own
  // sendDeferredRestoreStatus already covers that case).
  const _restoreAttemptNo = S._RESTORE_BACKOFF_ENABLED ? Number(S._restoreBackoff.peek(task.session_id)?.count || 0) : 0;
  if (_restoreAttemptNo >= 2) {
    startDeferred._announceDeferredRestoreRetry(session, {
      attempt: _restoreAttemptNo,
      maxAttempts: S._RESTORE_BACKOFF_MAX_AUTO,
      source: String(opts.source || ''),
    });
  }
  const inputGeneration = session._deferredInputGeneration
    || Math.max(1, Number(session._terminalLifecycleCounter || 0) + 1);
  session._deferredInputGeneration = inputGeneration;
  let launchGeneration = suppliedPlan.generation;
  if (launchGeneration <= 0) {
    const reserved = S._codingSessionGenerationRuntime.revalidateReservation(await S._codingSessionGenerationRuntime.reserveSessionGeneration(task.session_id, Math.max(inputGeneration - 1, Number.isSafeInteger(session._launchPlanGeneration) ? session._launchPlanGeneration : 0)));
    if (!reserved.ok) { wsOutbound.recordSessionDiagnostic(task.session_id, 'launch-generation-refused', { code: reserved.code, message: reserved.message }); _setDeferredRestoreStarting(session, false, 'LaunchGenerationUnavailable'); resumeLifecycle._releaseResumeStormBudgetIfHeld(session); return false; }
    launchGeneration = reserved.generation;
  }
  session._launchPlanGeneration = launchGeneration;
  if (typeof opts.onLaunchGenerationReserved === 'function') {
    opts.onLaunchGenerationReserved(launchGeneration);
  }
  // Snapshot recovery and launch planning run concurrently off main. Input remains queued on the
  // placeholder and is flushed only after this exact launch generation owns a live PTY.
  let restoreSeedSnapshot;
  let launchPlanResult;
  let runDeferredLaunchPlan;
  try {
    await S._restoreBurstYield();
    const restoreArgs = Array.isArray(task.args) ? task.args : session.args;
    const restoreAgentType = S.detectAgentType(task.cmd);
    const restoreResume = S.extractResumeTarget(restoreAgentType, restoreArgs);
    runDeferredLaunchPlan = async (previousPlan) => { // the rung retry passes previousPlan as its explicit REPLACEMENT proof; a supplied transition target keeps its existing verbatim shortcut
      if (suppliedLaunchPlan) return { status: 'ready', plan: suppliedLaunchPlan, preparedForTransition: true };
      // No requestClass override -- this always rides the op's
      // own registry-declared 'interactive' class now, see the comment above this function's
      // `_restoreSource` line for why the prior background-origin downgrade to 'batch' is gone.
      const launchMetadata = await runCtm._runReadPoolOp('readLaunchMetadata', {
        dbPath: S.dbModule.getDbPath(),
        baseDbPath: S.dbModule.getDbPath(), // The ledger (transcript_files) lives in the base file; dbPath is rewritten to the core sibling
        sessionId: task.session_id,
        resumeId: restoreResume?.sessionId || '',
        telemetryReason: 'deferred-launch-preflight',
      }, {
        timeoutMs: 10_000,
      });
      apiInstance._cacheSessionOwnershipProjection(task.session_id, launchMetadata?.resolved || launchMetadata || null);
      // Same "'' means no setting" contract as the interactive path above.
      const restoreMcpProfile = wsOutbound._sessionMcpProfileSetting(task);
      const warmPlanInputs = await pdbOwner._launchPlanWarmInputs({
        agentType: restoreAgentType,
        cwd: task.cwd,
        launchMetadata,
        mcpProfile: restoreMcpProfile,
      });
      // The DEFERRED path reads the SAME trusted service directly, never a copy.
      // `cwd` is the restored session's own folder, so a session outside a git work tree
      // never consults the service at all.
      const githubSpec = await readGithubLaunchSpecFields({
        service: S.githubSessionService || null,
        sessionId: task.session_id,
        explicitAccountId: task.github_account_id,
        agentRole: session.agentRole,
        cwd: task.cwd,
      });
      const result = await S._launchPlanCoordinator.prepare(task.session_id, launchGeneration, {
        cmd: task.cmd,
        args: restoreArgs,
        cwd: task.cwd,
        modelId: task.model_id,
        env: { ...process.env, ...(session._launchEnvOverrides || {}), ...launchStorageEnv },
        ...githubSpec,
        homeDir: opts.launchHomeDir || S.serverConfig.HOME,
        cliCacheFile: S.AGENT_CLI_CACHE_FILE,
        codexHome: opts.launchCodexHome || S.codexPaths.codexHome(opts.launchHomeDir || S.serverConfig.HOME),
        codexTransportGuard: S.serverConfig.CTM_CODEX_MCP_TRANSPORT_GUARD !== '0',
        memdaPort: S.MEMDA_PORT,
        isRestore: true,
        launchMetadata,
        mcpProfile: restoreMcpProfile,
        // A GitHub-enabled restore never replays a warm plan (the warm key cannot yet
        // carry the account binding), so the binding is always re-resolved for THIS launch.
        warmPlanInputs: githubSpec.githubLaunchInputs ? null : warmPlanInputs,
        // This activation, whatever its background/user-click origin, is a
        // real launch — not launch-plan-pool maintenance — so it always uses the
        // pool's interactive lane (only _refreshLaunchReadiness's periodic CLI/codex-config
        // refresh tags 'background'). See lib/launch-plan-pool.js.
        lane: 'interactive',
        transcriptTrashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT, // findTrashedTranscript() seam
      }, previousPlan ? { replacesPlan: previousPlan } : undefined);
      if (result?.plan) pdbOwner._noteLaunchPlanReadinessGeneration(result.plan);
      return result;
    };
    const launchPlanPromise = runDeferredLaunchPlan();
    [restoreSeedSnapshot, launchPlanResult] = await Promise.all([
      restoreIdentity._readScrollbackSnapshotForRestoreAsync(
        task.session_id,
        restoreIdentity._expectedRestoredScrollbackAgentSessionId(session),
        'restore-spawn-seed',
      ),
      launchPlanPromise,
      S.agentSessionKernel.hasSessionCache(task.session_id)
        ? Promise.resolve(true)
        : runCtm._hydrateCanonicalAgentEventCaches([task.session_id]),
    ]);
  } catch (error) {
    _setDeferredRestoreStarting(session, false, 'PrepareFailed');
    // A read-pool ADMISSION failure (the lane was full/paused, or
    // the pool itself is disabled) is a fact about the POOL at this instant, never about this
    // session's data or its agent -- the prior code folded it into the same generic
    // 'restore_prepare_failed' reason a genuinely bad launch config gets, which is how a
    // transient lane pause got attributed to the session/agent. Tag it distinctly so it is
    // retried via the existing restore-backoff cooldown rather than treated as a hard failure.
    const _isReadPoolAdmissionFailure = S.READ_POOL_ADMISSION_ERROR_CODES.has(String(error?.code || ''));
    const _prepareFailureCode = _isReadPoolAdmissionFailure
      ? 'prepare_deferred'
      : (error instanceof S.LaunchPlanUnavailableError ? error.code : 'restore_prepare_failed');
    // Retryable/attempt are now a PRECEDING statement
    // (previously computed inline inside the recordSessionDiagnostic() call) so `attempt` can be
    // destructured alongside `retryable` without a second _restoreFailureWirePayload() call --
    // this does not disturb tests-integration/read-pool-admission-not-blamed.test.js, which
    // anchors on the `_isReadPoolAdmissionFailure`/`_prepareFailureCode` derivation ABOVE this
    // comment and stops slicing at the literal string `recordSessionDiagnostic(task.session_id,`,
    // still present verbatim below. attempt is read from the SAME wire-contract
    // payload retryable already comes from -- one call, both fields destructured -- so this
    // diagnostic's attempt counter can never drift from what the client actually saw over the
    // WS (the `session-restore-failed` payload a few lines below computes its own, separate,
    // payload instance, but restoreBackoff.peek() is pure/read-only, so both calls agree).
    const {
      retryable: _prepareFailureRetryable,
      attempt: _prepareFailureAttempt,
    } = startDeferred._restoreFailureWirePayload(task.session_id, {
      code: _prepareFailureCode,
      error,
      message: 'Session launch preparation is temporarily unavailable.',
      detail: error?.detail || null,
    });
    _recordDeferredRestorePrepareFailure(session, task.session_id, _prepareFailureCode, error, _restoreSource);
    wsOutbound.recordSessionDiagnostic(task.session_id, 'deferred-restore-prepare-failed', {
      source: _restoreSource,
      code: _prepareFailureCode,
      message: String(error?.message || error).slice(0, 240),
      retryable: _prepareFailureRetryable,
      attempt: _prepareFailureAttempt,
      detail: error?.detail || null,
      hint: String(error?.hint || ''), causeType: String(error?.causeType || ''),
    });
    recordRuntime._recordRuntimeSessionLifecycle(session, 'degraded', {
      reason: _prepareFailureCode,
      detail: String(error?.message || error),
      // This lifecycle row hardcoded retryable:true, so an EXHAUSTED
      // prepare failure was recorded as still-retrying while the very same failure's wire
      // payload (and the diagnostic row above it) correctly said false. One classification.
      retryable: _prepareFailureRetryable,
    });
    if (error instanceof S.LaunchPlanUnavailableError) {
      // One payload per failure, so every attached client agrees on retryable/attempt.
      const _preparePayload = startDeferred._restoreFailureWirePayload(task.session_id, {
        code: _prepareFailureCode,
        error,
        message: 'Session launch preparation is temporarily unavailable.',
        detail: error?.detail || null,
      });
      for (const client of session.clients || []) {
        if (client?.readyState === 1) {
          try { wsOutbound._wsSend(client, JSON.stringify(_preparePayload)); } catch {}
        }
      }
      // Server-owned retry, not just client re-narration.
      if (_preparePayload.retryable) S._scheduleDeferredRestoreRetry(session, { opts, retryAfterMs: _preparePayload.retryAfterMs, attempt: _prepareFailureAttempt, code: _prepareFailureCode });
    }
    return false;
  }
  if (launchPlanResult?.status === 'stale') {
    _setDeferredRestoreStarting(session, false, 'LaunchPlanStale');
    return false;
  }
  if (S.sessions.get(task.session_id) !== session || !session._restoreDeferred) {
    _setDeferredRestoreStarting(session, false, 'SessionReplaced');
    return false;
  }
  const rungHook = await fireResume._resolveMissingTranscriptRung(task.session_id, launchPlanResult.plan, S.detectAgentType(task.cmd));
  if (rungHook.restored) {
    // The archived copy is back on disk: prepare the launch again and continue natively.
    try { launchPlanResult = await runDeferredLaunchPlan(launchPlanResult.plan); } catch (error) {
      _setDeferredRestoreStarting(session, false, 'PrepareFailed');
      S.errorSink.report('deferred-restore:replan-after-restore', error);
      return false;
    }
    if (launchPlanResult?.status === 'stale') {
      _setDeferredRestoreStarting(session, false, 'LaunchPlanStale');
      return false;
    }
  }
  // Same wait-then-re-plan-once contract as the create site, this site's runners.
  const cliHook = await agentCliUpdateWait.runAgentCliUpdateHook({ plan: launchPlanResult.plan, rungHook, site: 'deferred', sessionId: task.session_id, rerun: runDeferredLaunchPlan, record: wsOutbound.recordSessionDiagnostic });
  if (cliHook.stale) { _setDeferredRestoreStarting(session, false, 'LaunchPlanStale'); return false; }
  if (cliHook.result) launchPlanResult = cliHook.result;
  if (launchPlanResult.plan?.blockReason) {
    const code = String(launchPlanResult.plan.blockReason.code || 'launch_blocked');
    S._launchPlanCoordinator.markBlocked(task.session_id, launchGeneration, code, launchPlanResult.plan);
    fireResume._notifyPreparedResumePreflightFailure(
      task.session_id,
      null,
      launchPlanResult.plan.agentType || S.detectAgentType(task.cmd),
      cliHook.preflight,
    );
    const _planBlocked = fireResume.getSessionResumeBlocked(task.session_id);
    if (_planBlocked) S.sendResumeBlockedToClients(session.clients, S.resumeBlockedWire(task.session_id, _planBlocked, { agentType: session.agentType, rungWire: S.resumeBlockedRungWire(_planBlocked) }), wsOutbound._wsSend);
    wsOutbound.recordSessionDiagnostic(task.session_id, 'deferred-restore-blocked', {
      code,
      source: _restoreSource,
      resumeId: launchPlanResult.plan.blockReason.resumeId || '',
    });
    recordRuntime._recordRuntimeSessionLifecycle(session, 'degraded', {
      reason: code,
      detail: launchPlanResult.plan.blockReason.message || 'Session launch is blocked.',
      retryable: code === 'launch_rollout_index_pending' && launchPlanResult.plan.blockReason.deterministic !== true,
    });
    _setDeferredRestoreStarting(session, false, 'LaunchBlocked');
    if (fireResume._shouldRefreshLaunchReadinessForBlock(code, launchPlanResult.plan.blockReason.deterministic === true)) {
      pdbOwner._refreshLaunchReadiness().catch((e) => S.errorSink.report('launch-readiness:refresh', e));
    }
    return false;
  }
  // A pending model-transition journal is discoverable by CTM session even when the host receipt
  // did not survive. A target restore may bypass source recovery only when this internal call
  // carries an exact journal receipt, reserved target plan, route profile and staged token owner.
  // Every other restore must prove its durable args still name the journal source before the
  // abandoned candidate is terminalized and its exact staged token is revoked.
  try {
    const pendingTransition = await S.dbModule.getActiveCodingModelTransitionForSession?.(task.session_id) || null;
    if (pendingTransition) {
      const sourceRecipe = pendingTransition.source_recipe || {};
      const targetRecipe = pendingTransition.target_recipe || {};
      const restoreAgent = S.detectAgentType(task.cmd || '');
      const sourceThread = launchPlanResult.plan.resume?.sessionId
        || S.extractResumeTarget(restoreAgent, launchPlanResult.plan.args || [])?.sessionId || '';
      const sourceRoute = S.dbModule.getSessionLeadRoute(task.session_id) || null;
      const stagedToken = targetRecipe.routeId ? S.dbModule.getCodingModelTransitionStagedToken?.({
        ctmSessionId: task.session_id, transitionId: pendingTransition.transition_id,
        generation: pendingTransition.target_generation,
      }) : null;
      let authorizedTarget = false;
      if (opts.leadModelTransition || String(opts.source || '') === 'lead-model') {
        const targetAuthorization = require('../../lib/lead-model-restore-reconciliation').authorizeLiveTargetRestore({
          transition: pendingTransition, options: opts, launchPlan: launchPlanResult.plan, stagedToken,
        });
        authorizedTarget = targetAuthorization.authorized === true;
        if (!authorizedTarget) {
          wsOutbound.recordSessionDiagnostic(task.session_id, 'lead-transition-target-restore-refused', {
            transition_id: String(pendingTransition.transition_id || '').slice(0, 16),
            reason: targetAuthorization.reason || 'host_target_receipt_mismatch',
          });
          _setDeferredRestoreStarting(session, false, 'LeadTransitionTargetOwnerMismatch');
          return false;
        }
      }
      if (authorizedTarget) {
        // The live controller has a complete host receipt for this exact in-flight target.
        // It owns the transition and will advance the journal after first-turn verification.
      } else {
      const exactSource = sourceRecipe.harness === (restoreAgent === 'codex' ? 'codex-cli' : 'claude-code')
        && String(sourceRecipe.wireModelId || sourceRecipe.sourceModelId || '') === String(task.model_id || '')
        && String(sourceRecipe.providerThreadId || '') === String(sourceThread)
        && (sourceRecipe.routeId ?? null) === (sourceRoute?.route_id ?? sourceRoute?.routeId ?? null)
        && (!sourceRecipe.routeId || (sourceRecipe.routeId === (sourceRoute?.route_id || sourceRoute?.routeId)
          && sourceRecipe.wireModelId === sourceRoute.model));
      if (!exactSource) {
        // The task no longer names the journal SOURCE -- but `startup_tasks.model_id`
        // was rewritten to the TARGET model by the target's own transcript identity, so a session whose
        // switch never got a confirmed target turn and whose process was later parked/restarted can never
        // match here. Classify: an unconfirmed target with no live owner is a two-phase-commit "presumed
        // abort" and the SOURCE recipe is restored through the actors boot adoption already uses for an
        // orphan target. Every other class keeps today's refusal byte-for-byte.
        const restoreClass = require('../../lib/lead-model-restore-reconciliation').classifyDeferredTransitionRestore({
          transition: pendingTransition, options: opts, exactSource,
        });
        if (restoreClass === 'presumed-abort') {
          const aborted = await require('../../lib/lead-model-restore-reconciliation').runPresumedAbort({
            sessionId: task.session_id, transition: pendingTransition, stagedToken,
            leadModelSwitch: S.leadModelSwitch,
            getActiveTransition: async (id) => (await S.dbModule.getActiveCodingModelTransitionForSession?.(id)) || null,
            sourceLaunchContext: session._modelTransitionLaunchContext,
            recordDiagnostic: wsOutbound.recordSessionDiagnostic,
            clearRestoreLatch: () => _setDeferredRestoreStarting(session, false, 'LeadTransitionPresumedAbort'),
          });
          return aborted?.relaunch === true ? _startDeferredRestoreSessionNow(session, opts) : false;
        }
        wsOutbound.recordSessionDiagnostic(task.session_id, 'lead-transition-source-restore-refused', {
          transition_id: String(pendingTransition.transition_id || '').slice(0, 16),
          reason: 'startup_task_not_exact_source',
        });
        _setDeferredRestoreStarting(session, false, 'LeadTransitionSourceOwnerMismatch');
        return false;
      }
      const reconciled = await S.leadModelSwitch.reconcileUnownedTransition({ sessionId: task.session_id,
        transition: pendingTransition, stagedToken, reason: 'source_restored_without_surviving_candidate' });
      if (!reconciled.ok) {
        wsOutbound.recordSessionDiagnostic(task.session_id, 'lead-transition-source-restore-refused', {
          transition_id: String(pendingTransition.transition_id || '').slice(0, 16),
          reason: reconciled.reason || 'transition_reconciliation_failed',
        });
        _setDeferredRestoreStarting(session, false, 'LeadTransitionReconciliationFailed');
        return false;
      }
      }
    }
  } catch (error) {
    wsOutbound.recordSessionDiagnostic(task.session_id, 'lead-transition-source-restore-refused', {
      reason: 'transition_reconciliation_unavailable', message: String(error?.message || error).slice(0, 160),
    });
    _setDeferredRestoreStarting(session, false, 'LeadTransitionReconciliationUnavailable');
    return false;
  }
  if (opts.expectedProviderThreadId) {
    const restoreAgent = S.detectAgentType(task.cmd);
    const resolvedThreadId = launchPlanResult.plan.resume?.sessionId
      || S.extractResumeTarget(restoreAgent, launchPlanResult.plan.args || [])?.sessionId || '';
    if (String(resolvedThreadId) !== String(opts.expectedProviderThreadId)) {
      wsOutbound.recordSessionDiagnostic(task.session_id, 'lead-source-recovery-resume-mismatch', {
        expectedGeneration: Number(opts.expectedSourceGeneration || 0),
        expectedThreadPrefix: String(opts.expectedProviderThreadId).slice(0, 8),
        actualThreadPrefix: String(resolvedThreadId).slice(0, 8),
      });
      _setDeferredRestoreStarting(session, false, 'LeadSourceRecoveryResumeMismatch');
      return false;
    }
  }
  // The transcript step. The guarded `.bak` copy, or -- when the manifest owns the live
  // path -- the archive fall-through in the helper. Only this guard and the failure record stay
  // here; the mechanics are in _restoreDeferredTranscriptForLaunch (own-line budget).
  const resumePreflight = launchPlanResult.plan.resume?.preflight;
  if (resumePreflight?.restoreFromBak && resumePreflight.transcriptPath) {
    const transcript = await _restoreDeferredTranscriptForLaunch(task, launchPlanResult);
    if (transcript.status === 'restored') {
      // The archived copy is back on disk: prepare the launch again and continue natively.
      try { launchPlanResult = await runDeferredLaunchPlan(launchPlanResult.plan); } catch (error) {
        _setDeferredRestoreStarting(session, false, 'PrepareFailed');
        S.errorSink.report('deferred-restore:replan-after-restore', error);
        return false;
      }
      if (launchPlanResult?.status === 'stale') { _setDeferredRestoreStarting(session, false, 'LaunchPlanStale'); return false; }
    } else if (transcript.status === 'failed') {
      _setDeferredRestoreStarting(session, false, 'TranscriptRestoreFailed');
      S._launchPlanCoordinator.markFailed(task.session_id, launchGeneration, 'launch_transcript_restore_failed', launchPlanResult.plan);
      wsOutbound.recordSessionDiagnostic(task.session_id, 'deferred-restore-transcript-copy-failed', {
        error: transcript.reason, rung: transcript.rung || '',
      });
      recordRuntime._recordRuntimeSessionLifecycle(session, 'degraded', {
        reason: 'launch_transcript_restore_failed',
        detail: transcript.reason,
        retryable: true,
      });
      return false;
    }
  }
  // Runs after transcript restore, before the storm admission, so it never holds a ticket.
  await S._awaitCodexMcpReadinessForPlan(task.session_id, launchPlanResult.plan, {
    source: _restoreSource,
    announce: S.mcpWaitAnnouncer(startDeferred._announceDeferredRestoreRetry, session, { attempt: _restoreAttemptNo, maxAttempts: S._RESTORE_BACKOFF_MAX_AUTO, source: _restoreSource }),
  });
  await S._awaitCodexMcpReadinessForPlan(task.session_id, launchPlanResult.plan, {
    source: _restoreSource,
    announce: (info) => startDeferred._announceDeferredRestoreRetry(session, {
      attempt: _restoreAttemptNo, maxAttempts: S._RESTORE_BACKOFF_MAX_AUTO, source: _restoreSource,
      phase: 'mcp-wait', waitedMs: info.waitedMs,
    }),
  });
  if (S.sessions.get(task.session_id) !== session || !session._restoreDeferred) {
    _setDeferredRestoreStarting(session, false, 'McpWaitStale');
    return false;
  }
  // Gate a large-transcript resume BEFORE committing to spawn. `source` here is
  // already the normalized activation source (see _startDeferredRestoreSession, which
  // funnels both the background auto-resume drain — source: 'auto-resume' — and every
  // user/API-triggered wake — attach/input/remote-activate/queued-input/prewarm — through
  // this same function). 'prewarm' is a speculative background wake, not a click, so it
  // is treated as 'background' too, alongside the drain itself.
  const _resumeStormAgentType = launchPlanResult.plan?.agentType || S.detectAgentType(task.cmd);
  const _resumeStormTranscriptBytes = _resumeStormAgentType === 'codex'
    ? Number(launchPlanResult.plan?.resume?.rolloutInfo?.fileSize || 0)
    : (_resumeStormAgentType === 'claude'
        ? Number(launchPlanResult.plan?.resume?.preflight?.transcriptSize || 0)
        : 0);
  let _resumeStormOrigin = S.activationOriginForSource(_restoreSource);
  if (S.RESUME_STORM_BUDGET_ENABLED) {
    const _resumeStormAdmitStartedAt = Date.now();
    session._resumeStormOrigin = _resumeStormOrigin;
    const _resumeStormAdmissionPromise = S._resumeStormBudget.admit({
      origin: _resumeStormOrigin,
      transcriptBytes: _resumeStormTranscriptBytes,
      onPosition: (position) => {
        const current = S.sessions.get(task.session_id);
        if (current === session && session._restoreDeferred) {
          resumeLifecycle._notifyResumeStormQueueState(session, position > 0, position, session._resumeStormOrigin);
        }
      },
    });
    session._resumeStormBudgetTicket = _resumeStormAdmissionPromise.ticket || null;
    const _pendingPromotionSource = String(session._resumeStormPromotionRequestedSource || '');
    if (_pendingPromotionSource) {
      resumeLifecycle._promotePendingResumeStormAdmission(session, _pendingPromotionSource);
    }
    const _resumeStormAdmission = await _resumeStormAdmissionPromise;
    if (_resumeStormAdmission.promoted || session._resumeStormOrigin === 'user-click') {
      _resumeStormOrigin = 'user-click';
    }
    if (S.sessions.get(task.session_id) !== session || !session._restoreDeferred) {
      // Went stale while queued on the budget (e.g. the user closed the tab). Release
      // immediately — nothing downstream will ever reach _clearResumeLoading for it.
      if (_resumeStormAdmission.gated) S._resumeStormBudget.release(_resumeStormAdmission.ticket);
      session._resumeStormBudgetTicket = null;
      _setDeferredRestoreStarting(session, false, 'ResumeStormStale');
      return false;
    }
    session._resumeStormBudgetHeld = _resumeStormAdmission.gated;
    if (_resumeStormAdmission.queued) {
      wsOutbound.recordSessionDiagnostic(task.session_id, 'resume-storm-budget-queued', {
        origin: _resumeStormOrigin,
        transcriptBytes: _resumeStormTranscriptBytes,
        waitedMs: Date.now() - _resumeStormAdmitStartedAt,
        promoted: _resumeStormAdmission.promoted === true,
      });
    }
  }
  if (!(await runGithubBeforeDeferredRestore({ plan: launchPlanResult.plan, env: process.env, nodePath: process.execPath, service: S.githubSessionService || null, sessionId: task.session_id, coordinator: S._launchPlanCoordinator, generation: launchGeneration, report: (event, detail) => wsOutbound.recordSessionDiagnostic(task.session_id, event, detail), setStarting: () => _setDeferredRestoreStarting(session, false, 'GithubLauncherInstallFailed'), releaseBudget: () => resumeLifecycle._releaseResumeStormBudgetIfHeld(session) }))) return false;
  const existingClients = Array.isArray(session.clients) ? session.clients.slice() : [];
  const geometryLeaseBeforeRestore = S._geometryLease(session, task.session_id);
  if (!markDeferredRestoreSpawning({ coordinator: S._launchPlanCoordinator, sessionId: task.session_id, generation: launchGeneration, plan: launchPlanResult.plan, releaseBudget: () => resumeLifecycle._releaseResumeStormBudgetIfHeld(session), setStarting: (reason) => _setDeferredRestoreStarting(session, false, reason) })) return false;
  // Capture the placeholder's cached-snapshot fields BEFORE _destroySession
  // discards the placeholder, so the freshly created session below can inherit them and
  // session-restore-started can report cached:true instead of always false. Every own key
  // prefixed _cachedSnapshot -- not a hand-picked subset -- so sendCachedSnapshot's fuller
  // field set (interim/composed/marker/display/renderer/composedAt/ageLabel, etc.) survives
  // the handoff too.
  const placeholderSnapshot = {};
  for (const k of Object.keys(session)) {
    if (k.startsWith('_cachedSnapshot') && session[k] != null) placeholderSnapshot[k] = session[k];
  }
  const startupAttempt = apiResume._newPtyStartupAttempt(task.session_id);
  if (opts.leadModelTransition) {
    const issued = require('../../lib/deferred-restore-attempt').issueDeferredRestoreAttempt({
      attempt: startupAttempt, sourceSession: session, launchPlan: launchPlanResult.plan,
      generation: launchGeneration, coordinator: S._launchPlanCoordinator,
      getSession: (sessionId) => S.sessions.get(sessionId) || null,
      transitionSignal: opts.transitionSignal || null, transitionClaim: opts.leadModelTransition,
    });
    if (!issued) {
      resumeLifecycle._releaseResumeStormBudgetIfHeld(session);
      _setDeferredRestoreStarting(session, false, 'LeadTransitionAttemptIssueRefused');
      wsOutbound.recordSessionDiagnostic(task.session_id, 'lead-transition-attempt-issue-refused', {
        generation: launchGeneration,
      });
      return false;
    }
  }
  S._trustedLaunchPlans.add(launchPlanResult.plan);
  try {
    await getHeadless._destroySession(
      task.session_id,
      'process-restart',
      { retireRuntime: false },
    );
  } catch (error) {
    require('../../lib/deferred-restore-attempt').retireDeferredRestoreAttempt(startupAttempt);
    throw error;
  }
  session._wakePhases = { ...(session._wakePhases || {}), spawnStartedAt: Date.now() };
  // The worker has completed all filesystem/config launch planning. Main now validates the
  // generation, commits the in-memory session, and hands the immutable plan to the PTY owner.
  S._deferredRestoreBroadcastDepth += 1;
  let createError = null;
  try {
    const restoreCreateMessage = {
      id: task.session_id,
      label: task.label,
      cmd: task.cmd,
      args: Array.isArray(task.args) ? task.args : session.args,
      cwd: task.cwd,
      model_id: task.model_id,
      ...(Object.keys(launchStorageEnv).length
        || restoreReconciliation.getPrivateSourceRecoveryEnvironment(launchStorageEnv)
        ? { env: launchStorageEnv } : {}),
      agentType: task.type === 'memda' ? 'memda' : undefined,
      chatSessionId: task.chat_session_id || undefined,
      attention_dismissed_at: task.attention_dismissed_at || 0,
      attention_dismissed_input_at: task.attention_dismissed_input_at || 0,
      last_user_prompt_input_at: task.last_user_prompt_input_at || 0,
      last_meaningful_activity_at: task.last_meaningful_activity_at || task.lastMeaningfulActivityAt || session.lastMeaningfulActivityAt || 0,
      created_at: task.created_at || session._ctmOriginalCreatedAt || session.createdAt || 0,
      lifecycle_pinned: task.lifecycle_pinned ?? task.lifecyclePinned ?? session._lifecyclePinned ?? false,
      cols: opts.cols || session._ptyCols || 120,
      rows: opts.rows || session._ptyRows || 30,
      terminalDimsMeasured: opts.terminalDimsMeasured === true,
      _ctmOriginalCreatedAt: S.parseSessionStartMs(task.created_at) || session._ctmOriginalCreatedAt || session.createdAt,
      _isRestore: true,
      _restoreStarting: true,
      _restoreInterruption: session._restoreInterruption || task._restoreInterruption || null,
      _wakeStartedAt: session._wakeStartedAt || 0,
      _wakeBusyAt: session._wakeBusyAt || 0,
      _wakePhases: { ...(session._wakePhases || {}) },
      _wakeAttributionTimer: session._wakeAttributionTimer || null,
      _restoreSeedSnapshot: restoreSeedSnapshot,
      _deferRestoreSeedHydration: true,
      _preparedLaunchPlan: launchPlanResult.plan,
      // Forward this resume's held storm-budget slot (if any) to the new live
      // session object handleCreate is about to build — see the matching
      // `_resumeStormBudgetHeld` field on that object literal.
      _resumeStormBudgetHeld: !!session._resumeStormBudgetHeld,
      _resumeStormBudgetTicket: session._resumeStormBudgetTicket || null,
      // The deferred placeholder is replaced atomically by the live PTY session. Carry its
      // subscribers through creation so even a very fast exit can report to the right clients.
      _resumeClients: existingClients,
      _ptyStartupAttempt: startupAttempt,
      _launchModelOverride: typeof opts.launchModelOverride === 'string' ? opts.launchModelOverride : undefined,
      _launchEffortOverride: typeof opts.launchEffortOverride === 'string' ? opts.launchEffortOverride : undefined, // lead-model switch: '' = model default for this one launch
      ...(Object.hasOwn(opts, 'launchLeadRoute') ? { _launchLeadRoute: opts.launchLeadRoute } : {}), // routed lead switch: object = routed, null = explicitly native
      ...(opts.leadModelTransition ? { _leadModelTransition: opts.leadModelTransition } : {}),
      ...(opts.transitionSignal ? { _transitionSignal: opts.transitionSignal } : {}),
    };
    restoreReconciliation.attachCapturedEmptySourceEnvironmentRestore(session, restoreCreateMessage);
    // Source rollback credentials remain in the helper's private WeakMap, never an enumerable
    // create message field, startup task, journal row, or diagnostic.
    restoreReconciliation.carryPrivateSourceRecoveryEnvironment(launchStorageEnv, restoreCreateMessage);
    await apiResume.handleCreate(null, restoreCreateMessage);
  } catch (error) {
    createError = error;
  } finally {
    require('../../lib/deferred-restore-attempt').retireDeferredRestoreAttempt(startupAttempt);
    S._deferredRestoreBroadcastDepth = Math.max(0, S._deferredRestoreBroadcastDepth - 1);
    if (S._deferredRestoreBroadcastDepth === 0 && S._deferredRestoreBroadcastPending) {
      S._deferredRestoreBroadcastPending = false;
      heartbeatToken.broadcastSessionList(false, { reason: 'deferred-restore-flush' });
    }
  }
  const restored = S.sessions.get(task.session_id);
  // The woken worker keeps its markers -- copied in memory from the placeholder (marked at creation/park); a wake can run inside a request zone, so no main-DB read here.
  if (restored) S.copyWorkerMarkers(session, restored);
  // The freshly created session has no snapshot of its own yet; inherit the
  // placeholder's so the sendCachedSnapshot loop below (and session-restore-started.cached)
  // can serve the persisted last screen instead of always reporting cached:false.
  if (restored) {
    for (const k of Object.keys(placeholderSnapshot)) {
      if (restored[k] == null) restored[k] = placeholderSnapshot[k];
    }
  }
  const restoreFullyOwned = !!restored
    && restored !== session
    && !restored._restoreDeferred
    && (restored.type === 'memda' || (
      S.ptyStartupCommitComplete(restored, startupAttempt)
    ));
  if (restoreFullyOwned) {
    S._announceRestoredSessionLive(restored, 'revived'); // Revived is not adopted; carries the interruption verdict
    if (typeof S._hostAdoptionRollup !== 'undefined') hostAdoptionMetrics.recordRestoreRevive(S._hostAdoptionRollup, task.session_id, { reviveReason: task._reviveReason }); // A warm-woken placeholder is a revive with no host (reason + prose in lib/host-adoption-metrics.js recordRestoreRevive; the rollup is injected state, so a harness that omits it records nothing)
    const hadGeometryLease = !!geometryLeaseBeforeRestore?.clientId;
    const geometryOwnerGeneration = Number(geometryLeaseBeforeRestore?.ownerGeneration || 0);
    const geometryMeasurementId = Number(geometryLeaseBeforeRestore?.measurementId || 0);
    const geometryOwner = S._geometryOwnerClient(restored, task.session_id);
    const restoredLease = S._geometryLease(restored, task.session_id);
    const geometryTransferred = !!geometryOwner
      && restoredLease?.clientId === geometryLeaseBeforeRestore?.clientId
      && Number(restoredLease?.socketGeneration || 0)
        === Number(geometryLeaseBeforeRestore?.socketGeneration || 0)
      && Number(restoredLease?.ownerGeneration || 0) === geometryOwnerGeneration
      && Number(restoredLease?.measurementId || 0) === geometryMeasurementId;
    if (hadGeometryLease) {
      wsOutbound.recordSessionDiagnostic(task.session_id, 'terminal-geometry-restore-handoff', {
        disposition: geometryTransferred ? 'transferred' : 'rejected',
        ownerGeneration: geometryOwnerGeneration,
        measurementId: geometryMeasurementId,
      });
    }
    // handleCreate copied the held flag onto the live object it built, so BOTH
    // objects now claim the same single slot. Ownership moves to the live object here
    // (its _clearResumeLoading / pty onExit will release it); strip the placeholder's
    // claim so no later path can release the same slot twice — a double release would
    // hand a phantom slot to a queued waiter and breach the concurrency cap.
    session._resumeStormBudgetHeld = false;
    session._resumeStormBudgetTicket = null;
  }
  if (createError || !restoreFullyOwned) {
    const rollback = await apiResume._rollbackPtyStartupAttempt(
      startupAttempt,
      createError ? 'deferred-session-setup-threw' : 'deferred-session-setup-incomplete',
      { retireRuntime: false },
    );
    if (!rollback.closed) {
      resumeLifecycle._releaseResumeStormBudgetIfHeld(restored || session);
      S._launchPlanCoordinator.markFailed(task.session_id, launchGeneration, 'setup_rollback_failed', launchPlanResult.plan);
      wsOutbound.recordSessionDiagnostic(task.session_id, 'deferred-restore-rollback-failed', {
        source: _restoreSource,
        code: String(rollback.error?.code || 'setup_rollback_failed'),
      });
      recordRuntime._recordRuntimeSessionLifecycle(restored || session, 'degraded', {
        reason: 'setup_rollback_failed',
        detail: 'Terminal startup did not commit and its route could not be closed safely.',
        retryable: true,
      });
      restoreIdentity._refuseDeferredRestoreInputs(session); // Restore never reached a live PTY
      return false;
    }
    // The resume never reached a live PTY, so it will never hit _clearResumeLoading
    // or the pty onExit release. Both objects may claim the SAME slot (handleCreate copies
    // the flag), so release it through exactly one of them — the live-but-rejected object
    // when it exists, else the placeholder.
    if (restored && restored !== session && restored._resumeStormBudgetHeld) {
      session._resumeStormBudgetHeld = false;
      session._resumeStormBudgetTicket = null;
      resumeLifecycle._releaseResumeStormBudgetIfHeld(restored);
    } else {
      resumeLifecycle._releaseResumeStormBudgetIfHeld(session);
    }
    S._launchPlanCoordinator.markFailed(
      task.session_id,
      launchGeneration,
      createError ? String(createError.code || 'session_setup_failed') : 'session_setup_incomplete',
      launchPlanResult.plan,
    );
    S.sessions.set(task.session_id, session);
    // The loop is moving past this task either way -- announce so a
    // socket retained by the restore-window verdict re-requests bootstrap (which correctly
    // finds this session not-live) instead of waiting out its deadline for a wake-ready that
    // will never come, and push visibility unconditionally.
    S._announceRestoredSessionLive(session, 'create-rollback');
    _setDeferredRestoreStarting(session, false, 'CreateRollback');
    wsOutbound.recordSessionDiagnostic(task.session_id, 'deferred-restore-create-rollback', {
      source: _restoreSource,
      code: createError
        ? String(createError.code || 'session_setup_failed')
        : 'session_setup_incomplete',
      errorName: String(createError?.name || ''),
      message: String(createError?.message || '').replace(/[\r\n\t]+/g, ' ').slice(0, 200),
    });
    console.error(
      `[session-create] rolled back deferred ${String(task.session_id).slice(0, 8)} `
      + `code=${createError ? String(createError.code || 'session_setup_failed') : 'session_setup_incomplete'}`
      + (createError?.message
        ? ` error=${String(createError.message).replace(/[\r\n\t]+/g, ' ').slice(0, 200)}`
        : ''),
    );
    const _newlyBlocked = fireResume.getSessionResumeBlocked(task.session_id);
    recordRuntime._recordRuntimeSessionLifecycle(session, 'degraded', {
      reason: _newlyBlocked?.code || (createError
        ? String(createError.code || 'session_setup_failed')
        : 'session_setup_incomplete'),
      detail: _newlyBlocked?.message || 'Terminal process setup did not complete during restore.',
      retryable: !_newlyBlocked,
    });
    // handleCreate's preflight gates (Claude ~28133, codex ~28210) mark the session
    // resume_blocked BEFORE returning early on a deterministic prerequisite failure. If that
    // happened on THIS attempt, surface the actionable reason instead of the generic banner —
    // a missing file will not appear on the next tick, so there is nothing to wait out (and
    // every future call into this function short-circuits at the top before reaching here).
    if (_newlyBlocked) {
      S.sendResumeBlockedToClients(existingClients, S.resumeBlockedWire(task.session_id, _newlyBlocked, { agentType: session.agentType, rungWire: S.resumeBlockedRungWire(_newlyBlocked) }), wsOutbound._wsSend);
    } else {
      for (const client of existingClients) {
        if (client && client.readyState === 1) {
          wsOutbound._wsSend(client, JSON.stringify(startDeferred._restoreFailureWirePayload(task.session_id, {
            code: createError?.code || 'session_setup_incomplete',
            message: 'Terminal process failed to start during restore.',
          })));
        }
      }
    }
    restoreIdentity._refuseDeferredRestoreInputs(session); // Rolled back without a live PTY
    return false;
  }
  session._lastRestoreFailure = null; // This restore reached a live PTY, so the last prepare failure no longer describes it
  restored._lastFocusedAt = Number(session._lastFocusedAt || 0);
  S._launchPlanCoordinator.markLive(task.session_id, launchGeneration, launchPlanResult.plan);
  // restore-backoff: this restore produced a live session. Clear the breaker only once the
  // session proves STABLE (still live, not re-deferred / exited) after the stability window.
  // A giant session that goes live then exits before then never clears, so its cooldown keeps
  // growing and the re-attach loop stops. Deliberately NO clear-on-exit hook — that would reset
  // the very loop we are breaking.
  if (S._RESTORE_BACKOFF_ENABLED) {
    const _stableTimer = setTimeout(() => {
      const _cur = S.sessions.get(task.session_id);
      if (_cur && _cur.ptyProcess && !_cur._restoreDeferred && !_cur._exited && !_cur._closing) {
        S._restoreBackoff.recordSuccess(task.session_id);
      }
    }, S._RESTORE_BACKOFF_STABLE_MS);
    if (_stableTimer && typeof _stableTimer.unref === 'function') _stableTimer.unref();
  }
  // Deliver any phone messages queued while this session was deferred (auto-activate-on-send).
  // Fire-and-forget: the drain waits for the revived agent to settle, then types+Enters each
  // queued reply through the normal submission path. Triggered here — the single place a
  // deferred session goes live — so it covers explicit phone activate, the restore backoff
  // retry, and a desktop tab-open, not just the one caller that kicked this restore.
  if (S._pendingRemoteSubmissionsBySession.has(task.session_id)) {
    setTimeout(() => { recordRuntime._drainPendingRemoteSubmissions(task.session_id).catch(() => {}); }, 0);
  }
  // Memda sessions have no terminal/state-sync frames, so they have no frame hold to release later —
  // holding here would leave a dangling `_stateSyncRestoreHold` the Memda return path never clears.
  if (restored.type !== 'memda') stateSync._stateSyncHoldRestoreFrames(task.session_id, 'deferred-restore-start');
  // Re-derive the recipients HERE, at SEND time, not from the
  // pre-pipeline `existingClients` slice. `existingClients` was captured before the async launch
  // pipeline (runGithubBeforeDeferredRestore, the MCP-readiness waits, the storm-budget admission,
  // `_destroySession` + `apiResume.handleCreate`), so a viewer that attached to the deferred
  // placeholder while that pipeline ran is missing from it: it lands in the placeholder's
  // `session.clients` and, once handleCreate has swapped the live session in, in `restored.clients`.
  // The union (and the exact order/dedupe rule) is `_deferredRestoreStartedClients`, declared at the
  // top of this function.
  const restoreStartedClients = _deferredRestoreStartedClients(existingClients, session, restored);
  for (const client of restoreStartedClients) {
    if (client && client.readyState === 1 && !restored.clients.includes(client)) {
      restored.clients.push(client);
    }
  }
  restored._deferredInputGeneration = inputGeneration;
  // --- End synchronous critical section. The PTY is spawned and live in the
  // session map. Everything below (history, scrollback queue, snapshot, list
  // broadcast) is non-critical UI hydration; yield between phases so WS pings,
  // /api/health, and pending frames interleave instead of being starved for a
  // full session's worth of work. ---
  if (restored.type === 'memda') {
    restoreIdentity._refuseDeferredRestoreInputs(session, restored); // No PTY byte stream
    await S._restoreBurstYield();
    wsOutbound.recordSessionDiagnostic(task.session_id, 'deferred-memda-started', {
      source: opts.source || 'deferred-start',
      clients: restoreStartedClients.length,
    });
    for (const client of restoreStartedClients) {
      if (!client || client.readyState !== 1) continue;
      resolveMemda._sendMemdaSessionCreated(client, restored, { restoreSource: opts.source || 'deferred-start' });
    }
    await S._restoreBurstYield();
    if (!opts.coalesceBroadcast) heartbeatToken.broadcastSessionList(true, { reason: 'deferred-restore-start' });
    return true;
  }
  // See restoreIdentity._flushDeferredRestoreInputs (queued bytes, live PTY reached)
  restoreIdentity._flushDeferredRestoreInputs(session, restored, inputGeneration);
  // Fire-and-forget: the scrollback load+join+regex now runs on the DB-owner
  // worker thread. We send session-restore-started immediately (count pending)
  // and let the interim cache + background hydration arrive asynchronously —
  // never block handleCreate / _startDeferredRestoreSession on it.
  await S._restoreBurstYield();
  restoreIdentity._queueRestoredScrollbackForSession(task.session_id, 0).then((restoredBytes) => {
    if (!restoredBytes) stateSync._stateSyncReleaseRestoreFrameHold(task.session_id, 'no-restored-snapshot');
  }).catch((e) => {
    stateSync._stateSyncReleaseRestoreFrameHold(task.session_id, 'restore-snapshot-error');
    console.error('[ctm] deferred restore scrollback queue error:', e.message);
  });
  // ONE announce for the re-derived recipient set (see
  // `_announceDeferredRestoreStarted`, which owns the single spelling of the frame).
  _announceDeferredRestoreStarted(restoreStartedClients, restored, {
    sessionId: task.session_id,
    cols: opts.cols,
    rows: opts.rows,
    source: opts.source,
    scrollbackRows: opts.scrollbackRows,
    clientRestoreSeq: opts.clientRestoreSeq,
  }, wsOutbound._wsSend, cachedSnapshot.sendCachedSnapshot);
  await S._restoreBurstYield();
  // Batched auto-resume coalesces the all-sessions list refresh to one broadcast per
  // batch (the per-session client messages above already gave the opened tab feedback).
  if (!opts.coalesceBroadcast) heartbeatToken.broadcastSessionList(true, { reason: 'restore-start' });
  return true;
}
exports._setDeferredRestoreStarting = _setDeferredRestoreStarting;
exports._startDeferredRestoreSessionNow = _startDeferredRestoreSessionNow;
