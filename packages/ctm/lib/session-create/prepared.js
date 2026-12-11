'use strict';

// The ONE fingerprint definition lives in lib/session-create/identity.js; this module stamps it on a
// session it fully owned and compares it on the next same-id create.
const { createFingerprint } = require('./identity');
// The phase clock and the
// one `[create]` line. Every phase of this measured create is marked HERE — the provider prepare, the
// PTY spawn and the `created` send are inside the awaited `handleCreate` call and are the last phase
// (`providerMs`), so nothing else has to read the clock; `createFingerprint` reads only its nine
// named fields.
const { createPhaseClock, formatCreateLine } = require('./create-phases');
// The lead-chain clock and its one
// `[create-lead]` line. It is created HERE, rides the create message (`_leadChainClock`) to the two
// modules that span it, and is printed iff a span was recorded — so a worker/id-less create prints
// nothing at all.
const { createLeadChainClock, formatLeadChainLine } = require('./lead-chain-clock');
// The one-hop `X-CTM-Forwarded-By` accessor (never a second header reader) and the box's own load.
const { forwardedByOf } = require('../remote-machine-create');
// The launch
// path's GitHub glue -- the trusted selector read, the owned-launcher install and the selector pin.
const {
  readGithubLaunchSpecFields, installGithubLaunchersOrRefuse, finalizeGithubLaunch,
} = require('../github-launch-context');
const os = require('node:os');
// Wait out npm's in-flight agent-CLI
// reinstall (agent_cli_updating) and re-plan once, instead of quarantining the session.
const { runAgentCliUpdateHook } = require('../agent-cli-update-wait');

// The COMPLETE prepared-create
// orchestration, moved verbatim out of server.js's `handleCreatePrepared`. It owns one whole
// responsibility -- admitted request -> durable generation -> prepared current plan -> trusted
// startup attempt -> create -> exact ownership/rollback -> live -- and server.js keeps a thin,
// named `handleCreatePrepared` wrapper (plus the frozen `handleCreate` it calls) so every existing
// caller, runtime dependency and installed reference keeps working unchanged.
//
// `host` is explicit dependency injection and carries the SAME names the in-place body already
// read, so nothing is silently re-derived: createPreparedSessionCreate never executes a host
// callback, admission, env/config read or SQL while it is being created, and `process.env` is
// merged at EACH `runLaunchPlan` invocation -- never snapshotted here. `_ownerRecovery` is the one
// value read through `host` on every call (not destructured) because server.js assigns it during
// its own module evaluation; a captured copy would freeze a pre-assignment `undefined`.
//
// Corrections:
// 1. This module's two session reads go through the injected `getSession(id)` accessor -- the
// codebase's own read boundary (server.js passes server-state.js's `getSession`, which IS
//      `sessions.get(id)`) -- instead of the raw registry Map. Same lookup, no map alias, no
//      computed property, no second authority: the module simply has no raw session-map access.
//   2. The four best-effort error-frame sends below share ONE bounded `sendPreparedError` closure
//      that reports a FIXED code/message through the already-injected `errorSink` when delivery
//      fails, instead of swallowing the failure. The public frames, their codes/messages, the
//      `readyState === 1` gate and every return/rollback path are unchanged, and no payload, path,
//      argv, token or raw send-error text is ever echoed into the report. Every other `_wsSend` in
//      the handler (mcp_profile_invalid, launch-generation-refused, cwd-create-failed,
//      launch_transcript_restore_failed, the folder toast) keeps its original throwing behavior.
// The per-id IN-FLIGHT create ledger -- id -> { fingerprint }. One entry per create that has
// passed owner/MCP admission and has not yet left handleCreatePrepared; a second create with the
// SAME id AND the same fingerprint while the first is in flight is refused `create_in_progress`
// before it reserves a generation, plans, or spawns anything. The entry is deleted in the handler's
// `finally`, which covers every exit (success, typed refusal, early null return, throw). A DIFFERENT
// fingerprint never refuses and never overwrites the first entry (a model-switch relaunch
// stays the generation runtime's business).
const _inflightCreates = new Map();

/** The hop that FORWARDED this create, or '' for a local browser create. */
function _forwardedBy(ws) {
  return String(forwardedByOf({ ws }) || '');
}

/**
 * Write the one `[create]` line to the console the host injected (server.js passes the
 * process console). A host that hands over a partial console still prints through the real one, and a
 * console without `log` is skipped rather than thrown from the create's `finally` — telemetry may
 * never turn a completed create into a rejection.
 */
function _logCreateLine(console_, line) {
  const sink = console_ && typeof console_.log === 'function' ? console_ : globalThis.console;
  if (sink && typeof sink.log === 'function') sink.log(line);
}

function createPreparedSessionCreate(host) {
  const {
    // Admission / identity
    crypto, _sessionMcpProfileSetting, _wsSend, _codingSessionGenerationRuntime,
    recordSessionDiagnostic, isSessionResumeBlocked, clearSessionResumeBlocked, getSession,
    // The one `created` frame a duplicate create is re-answered.
    sendNativeSessionCreated,
    // Input / local path
    serverConfig, path, fs, detectAgentType, extractResumeTarget,
    // Metadata / planning
    _runReadPoolOp, dbModule, _cacheSessionOwnershipProjection, _launchPlanWarmInputs,
    _launchPlanCoordinator, AGENT_CLI_CACHE_FILE, codexPaths, process, MEMDA_PORT,
    _lifecycleWakeExperimentArm, SESSION_TRANSCRIPT_TRASH_ROOT, _noteLaunchPlanReadinessGeneration,
    // Seed / transcript / preflight
    _readScrollbackSnapshotForRestoreAsync, _resolveMissingTranscriptRung,
    _notifyPreparedResumePreflightFailure, _isDeterministicPreflightFailure,
    _shouldRefreshLaunchReadinessForBlock, _refreshLaunchReadiness, errorSink, transcriptSource,
    _awaitCodexMcpReadinessForPlan, _resumeReadyEstimator,
    // Trusted create / rollback
    _trustedLaunchPlans, _newPtyStartupAttempt, handleCreate, ptyStartupCommitComplete,
    _rollbackPtyStartupAttempt, console,
  } = host;

  // The OPTIONAL composition-root dependency. init/10.js injects the lazy getter
  // `() => S.githubSessionService` (created in server/init/14.js, which loads after this module),
  // so neither factory initialization nor a test host without the dep ever touches the binding.
  const getGithubSessionService = typeof host.getGithubSessionService === 'function'
    ? host.getGithubSessionService
    : null;

  // The ONE bounded path for the four best-effort error frames (planning failure, rung-retry
  // failure, blocked plan, rollback): same payload, same readyState gate, same normal return.
  function sendPreparedError(ws, payload) {
    if (ws?.readyState !== 1) return;
    try {
      _wsSend(ws, JSON.stringify(payload));
    } catch {
      errorSink.report('prepared-create:error-frame-send', Object.assign(
        new Error('Prepared-create error frame could not be delivered.'),
        { code: 'prepared_create_error_frame_send_failed' },
      ));
    }
  }

  // Admission, then the in-flight claim, then the unchanged orchestration. The
  // claim's `finally` wraps the WHOLE body, so every exit of the orchestration releases it -- and no
  // line of the orchestration itself had to move to make that true.
  //
  // That same `finally` (now wrapping the ADMISSION too, so a duplicate re-answer
  // an in-flight refusal and an unrecognized-profile refusal are covered as well) writes exactly ONE
  // `[create]` line per create, from the clock this handler owns — every phase, `providerMs` (the
  // awaited `handleCreate`) included, is marked inside this module. The line is the only new output:
  // no frame, timer, code path or return value changed.
  async function handleCreatePrepared(ws, msg) {
    // `report` is this create's own running outcome: the phase clock, the exit word, the last typed
    // code and the agent word. It is mutated by the orchestration below and read only by the `finally`.
    const report = {
      clock: createPhaseClock(),
      outcome: 'failed', // 'created' | 'duplicate' | 'refused' | 'failed'; the last is the safe default
      code: '-',
      // The launch's agent, filled in by the orchestration the moment it resolves it (the same
      // detectAgentType call it already made); a refusal before that keeps the client's own word.
      agent: typeof msg?.agentType === 'string' && msg.agentType ? msg.agentType : '-',
      // The last typed code this create reported (a refusal's own code, or sendPreparedError's
      // payload.code). Kept here so the `finally` can name the exit whatever produced it.
      noteCode(value) {
        if (value !== undefined && value !== null && value !== '') this.code = String(value);
      },
    };
    let id = '';
    let claimedInflight = false;
    try {
      if (host._ownerRecovery.rejectRequest(ws, msg)) return null;
      id = msg?.id || crypto.randomUUID();
      const preparedMsg = { ...(msg || {}), id, _createPhaseClock: report.clock };
      // Reject an unrecognized mcp_profile rather than silently defaulting -- pure input validation, deliberately AHEAD of the durable generation reservation (a typo'd profile must never depend on, or consume, store availability).
      const _rawMcpProfile = preparedMsg.mcp_profile ?? preparedMsg.mcpProfile;
      if (_rawMcpProfile !== undefined && _rawMcpProfile !== null && String(_rawMcpProfile).trim() !== '' && !_sessionMcpProfileSetting(preparedMsg)) {
        if (ws?.readyState === 1) _wsSend(ws, JSON.stringify({ type: 'error', code: 'mcp_profile_invalid', message: `Unknown mcp_profile: ${JSON.stringify(_rawMcpProfile)}` }));
        report.outcome = 'refused';
        report.noteCode('mcp_profile_invalid');
        return null;
      }
      // A client-supplied id is the Idempotency-Key, and both duplicate answers
      // are decided HERE, before any generation reservation, plan, markSpawning or markLive:
      //   - the id names a LIVE session spawned by an identical create => re-answer ONE `created`
      //     frame (same builder a fresh create uses) and return it; nothing is attached or rolled back;
      //   - an identical create is still in flight => one typed `create_in_progress` refusal.
      // A DIFFERENT fingerprint is NOT a duplicate: it walks today's path (attach, or the
      // generation runtime's model-switch relaunch) and leaves the other fingerprint's entry alone.
      const fingerprint = msg?.id ? createFingerprint(preparedMsg) : '';
      if (fingerprint) {
        const live = getSession(id);
        if (ws && live?.ptyProcess && live._createFingerprint === fingerprint) {
          sendNativeSessionCreated(ws, live);
          report.outcome = 'duplicate';
          return live;
        }
        const inFlight = _inflightCreates.get(id);
        if (inFlight && inFlight.fingerprint === fingerprint) {
          sendPreparedError(ws, {
            type: 'error',
            code: 'create_in_progress',
            id,
            message: 'A create for this session is already in progress',
          });
          report.outcome = 'duplicate';
          report.noteCode('create_in_progress');
          return null;
        }
        if (!inFlight) { _inflightCreates.set(id, { fingerprint }); claimedInflight = true; }
      }
      // Admission (owner recovery, input validation, both idempotency answers) ends here.
      report.clock.mark('admitMs');
      // The box says `create-accepted` ONCE, the instant admission is over and
      // BEFORE the first slow phase. Every awaited phase from here on (the generation reservation,
      // launch planning, the scrollback/rung/preflight work, the codex-MCP readiness await, the PTY
      // spawn and the `created` send) is a wait the hub's phase-A timer would otherwise burn as a
      // timeout on a loaded box, so the acceptance is the last thing said before the first of them.
      // The three exits ABOVE return before this line and therefore never accept: the live duplicate
      // and the in-flight duplicate already answer for themselves, and an unrecognized
      // mcp_profile is a refusal. Same injected `_wsSend` and the same `readyState === 1` gate
      // the mcp_profile refusal above uses; the create's own flow is otherwise untouched.
      if (ws && ws.readyState === 1) {
        try {
          _wsSend(ws, JSON.stringify({
            type: 'create-accepted',
            id,
            load1: Math.round(os.loadavg()[0] * 10) / 10,
            cores: os.cpus().length,
            at: Date.now(),
          }));
        } catch { /* expected: create-accepted is advisory — a socket that cannot take it is the hub's own close/timeout path, and the create proceeds */ }
      }
      const created = await _prepareCreateAdmitted(ws, msg, preparedMsg, id, fingerprint, report);
      report.outcome = created ? 'created' : 'failed';
      return created;
    } finally {
      if (claimedInflight) _inflightCreates.delete(id);
      _logCreateLine(console, formatCreateLine({
        id,
        agent: report.agent,
        forwardedBy: _forwardedBy(ws),
        outcome: report.outcome,
        code: report.code,
        clock: report.clock,
        load1: Math.round(os.loadavg()[0] * 10) / 10,
        cores: os.cpus().length,
      }));
    }
  }

  // The orchestration itself: byte-for-byte the body that used to be handleCreatePrepared's, from
  // the generation reservation on, plus the one fingerprint stamp on the owned success path.
  // Split out ONLY so the claim above can wrap every exit.
  async function _prepareCreateAdmitted(ws, msg, preparedMsg, id, fingerprint, report) {
    // One `clock.mark(key)` after each awaited phase of this orchestration. The
    // clock is the one carried on the prepared message, so provider-process.js and response.js mark
    // the SAME clock across the whole create (see lib/session-create/create-phases.js).
    const clock = report.clock;
    const reserved = _codingSessionGenerationRuntime.revalidateReservation(await _codingSessionGenerationRuntime.reserveSessionGeneration(id));
    clock.mark('reserveMs');
    if (!reserved.ok) {
      recordSessionDiagnostic(id, 'launch-generation-refused', { code: reserved.code, message: reserved.message });
      report.noteCode(reserved.code);
      if (ws?.readyState === 1) _wsSend(ws, JSON.stringify({ type: 'error', code: reserved.code, message: `Launch refused: ${reserved.message}` }));
      return null;
    }
    const generation = reserved.generation;
    // An explicit (non-restore) create for a blocked id is the user's resume-from-store launch; drop the block.
    if (msg?.id && !preparedMsg._isRestore && isSessionResumeBlocked(id)) { clearSessionResumeBlocked(id); const blocked = getSession(id); if (blocked) blocked._resumeBlocked = false; }
    let requestedCwd = String(preparedMsg.cwd || serverConfig.HOME || '').replace(/^~/, serverConfig.HOME);
    if (preparedMsg.createCwd && !preparedMsg._isRestore && requestedCwd) {
      if (!path.isAbsolute(requestedCwd)) requestedCwd = path.join(serverConfig.HOME || '', requestedCwd);
      try {
        await fs.promises.mkdir(requestedCwd, { recursive: true });
        clock.mark('mkdirMs');
        preparedMsg.cwd = requestedCwd;
        preparedMsg.createCwd = false;
        if (ws?.readyState === 1) {
          _wsSend(ws, JSON.stringify({ type: 'toast', message: `Created folder ${requestedCwd}`, level: 'success' }));
        }
      } catch (error) {
        report.noteCode('launch_cwd_create_failed');
        if (ws?.readyState === 1) {
          _wsSend(ws, JSON.stringify({ type: 'error', code: 'launch_cwd_create_failed', message: `Could not create folder: ${error.message}` }));
        }
        return null;
      }
    }
    const initialAgentType = detectAgentType(preparedMsg.cmd || preparedMsg.shell || serverConfig.SHELL || '/bin/zsh');
    // The agent word for the `[create]` line, taken from the launch's own detection
    // (never a second call site), so the line can never disagree with the plan that was built.
    report.agent = initialAgentType || report.agent;
    const initialResume = extractResumeTarget(initialAgentType, Array.isArray(preparedMsg.args) ? preparedMsg.args : []);
    const launchCwd = String(preparedMsg.cwd || serverConfig.HOME || '').replace(/^~/, serverConfig.HOME);
    // Only ever computed when the caller hasn't already supplied one — reused
    // below for BOTH the parallelization decision and the final assignment, so the two stay
    // in sync even though they're now separated by the Promise.all.
    const needsRestoreSeedSnapshot = preparedMsg._isRestore
      && !Object.prototype.hasOwnProperty.call(preparedMsg, '_restoreSeedSnapshot');
    let result;
    let restoreSeedSnapshot;
    const runLaunchPlan = async (previousPlan) => { // hoisted out of the try below: the rung retry passes previousPlan as its explicit REPLACEMENT proof for the ONE reserved generation
      const launchMetadata = await _runReadPoolOp('readLaunchMetadata', {
        dbPath: dbModule.getDbPath(),
        baseDbPath: dbModule.getDbPath(), // The ledger (transcript_files) lives in the base file; dbPath is rewritten to the core sibling
        sessionId: id,
        resumeId: initialResume?.sessionId || '',
        telemetryReason: 'launch-preflight',
        // HandleCreatePrepared only ever runs for a direct client create/resume
        // request — there is no background-origin caller — so this always keeps the op's
        // declared 'interactive' class (no downgrade needed here, unlike the deferred
        // auto-resume path in _startDeferredRestoreSessionNow).
      }, { timeoutMs: 10_000 });
      clock.mark('metaMs');
      _cacheSessionOwnershipProjection(id, launchMetadata?.resolved || launchMetadata || null);
      const mcpProfileSetting = _sessionMcpProfileSetting(preparedMsg); // '' = no setting (unrecognized already rejected above)
      const warmPlanInputs = await _launchPlanWarmInputs({
        agentType: initialAgentType,
        cwd: launchCwd,
        launchMetadata,
        mcpProfile: mcpProfileSetting,
      });
      clock.mark('warmMs');
      // The TRUSTED service read for this session's token-free launch inputs (see
      // lib/github-launch-context.js#readGithubLaunchSpecFields for the null/blocked/refusal rules).
      // `cwd` is the session's own folder, so a session outside a git work tree never
      // consults the service at all.
      const githubSpec = await readGithubLaunchSpecFields({ service: getGithubSessionService ? getGithubSessionService() : null, sessionId: id, explicitAccountId: preparedMsg.github_account_id, agentRole: preparedMsg.agentRole, cwd: launchCwd });
      const prepared = await _launchPlanCoordinator.prepare(id, generation, {
        cmd: preparedMsg.cmd || preparedMsg.shell || serverConfig.SHELL || '/bin/zsh',
        args: Array.isArray(preparedMsg.args) ? preparedMsg.args : [],
        cwd: launchCwd,
        modelId: preparedMsg.model_id,
        env: { ...process.env, ...(preparedMsg.env || {}) },
        // Whether this host consulted the selector service at all (drives the
        // non-owner strip even when the selection is null) and the token-free inputs the worker
        // resolves against the FINAL resume cwd -- never a token, a profile path or a trust flag.
        ...githubSpec,
        homeDir: serverConfig.HOME,
        cliCacheFile: AGENT_CLI_CACHE_FILE,
        codexHome: codexPaths.codexHome(),
        codexTransportGuard: serverConfig.CTM_CODEX_MCP_TRANSPORT_GUARD !== '0',
        memdaPort: MEMDA_PORT,
        skipProjectConfig: preparedMsg._skipProjectConfig === true,
        isRestore: preparedMsg._isRestore === true,
        // The role the plan worker needs to keep a WORKER out of the lead-only
        // ctm-chrome mount. It is the create request's own `agentRole` ('worker' for a delegated
        // worker, absent for a lead), the same field lib/session-create/identity.js already trusts —
        // never re-derived from args, which a worker's own `-c mcp_servers={}` would hide.
        agentRole: preparedMsg.agentRole,
        launchMetadata,
        devInstance: serverConfig.CTM_DEV_INSTANCE === '1' || serverConfig.NODE_ENV === 'test',
        wakeExperimentArm: _lifecycleWakeExperimentArm,
        mcpProfile: mcpProfileSetting,
        // The warm-plan KEY does not yet carry the account binding, so a GitHub-enabled
        // launch must never replay a warm plan prepared for a different binding: it always recomputes.
        warmPlanInputs: githubSpec.githubLaunchInputs ? null : warmPlanInputs,
        lane: 'interactive', // always a real launch, never launch-plan-pool maintenance
        transcriptTrashRoot: SESSION_TRANSCRIPT_TRASH_ROOT, // The findTrashedTranscript seam
      }, previousPlan ? { replacesPlan: previousPlan } : undefined);
      clock.mark('planMs');
      if (prepared?.plan) _noteLaunchPlanReadinessGeneration(prepared.plan);
      return prepared;
    };
    try {
      const launchPlanPromise = runLaunchPlan();

      if (needsRestoreSeedSnapshot) {
        // Mirrors the deferred-restore path's launchPlanPromise/scrollback Promise.all (see
        // _startDeferredRestoreSessionNow). The expected agent-session identity isn't resolved
        // yet at this point (DB resolution happens inside the prepare step above), so this uses
        // the best available hint — the raw --resume/--session-id target parsed straight from
        // args. Safe even if it later turns out wrong: a mismatched hint just fails the
        // snapshot's own identity check and discards it (_readScrollbackSnapshotForRestoreAsync),
        // it never corrupts anything.
        [restoreSeedSnapshot, result] = await Promise.all([
          _readScrollbackSnapshotForRestoreAsync(id, initialResume?.sessionId || '', 'restore-spawn-seed'),
          launchPlanPromise,
        ]);
      } else {
        result = await launchPlanPromise;
      }
    } catch (error) {
      report.noteCode(error?.code || 'launch_plan_failed');
      sendPreparedError(ws, { type: 'error', code: error?.code || 'launch_plan_failed', message: 'Could not prepare this session launch.' });
      return null;
    }
    if (result.status === 'stale') return null;
    const rungHook = await _resolveMissingTranscriptRung(id, result.plan, initialAgentType);
    clock.mark('rungMs');
    if (rungHook.restored) {
      // The archived copy is back on disk: prepare the launch again and continue natively.
      try { result = await runLaunchPlan(result.plan); } catch (error) {
        report.noteCode(error?.code || 'launch_plan_failed');
        sendPreparedError(ws, { type: 'error', code: error?.code || 'launch_plan_failed', message: 'Could not prepare this session launch.' });
        return null;
      }
      if (result.status === 'stale') return null;
    }
    // Wait out npm's in-flight reinstall, then re-plan once (lib/agent-cli-update-wait.js).
    const cliHook = await runAgentCliUpdateHook({ plan: result.plan, rungHook, site: 'create', sessionId: id, rerun: runLaunchPlan, record: recordSessionDiagnostic });
    if (cliHook.stale) return null;
    if (cliHook.result) result = cliHook.result;
    const resumePreflight = cliHook.preflight;
    if (result.plan.blockReason) {
      const code = String(result.plan.blockReason.code || 'launch_blocked'); report.noteCode(code);
      _launchPlanCoordinator.markBlocked(id, generation, code, result.plan);
      const notifiedAsResumeFailure = resumePreflight?.ok === false
        ? _notifyPreparedResumePreflightFailure(id, ws, result.plan.agentType || initialAgentType, resumePreflight)
        : false;
      if (!notifiedAsResumeFailure) {
        sendPreparedError(ws, { type: 'error', code, message: result.plan.blockReason.message || 'Session launch is blocked.' });
      }
      const blockDeterministic = resumePreflight?.ok === false ? _isDeterministicPreflightFailure(resumePreflight) : result.plan.blockReason.deterministic === true;
      if (_shouldRefreshLaunchReadinessForBlock(code, blockDeterministic)) _refreshLaunchReadiness().catch((e) => errorSink.report('launch-readiness:refresh', e));
      return null;
    }
    if (resumePreflight?.restoreFromBak && resumePreflight.transcriptPath) {
      // Copies only while the manifest does not own the live path (an archived one is restored by the ladder).
      try { await transcriptSource.copyBakToMissingLive(resumePreflight.transcriptPath); }
      catch (error) {
        _launchPlanCoordinator.markFailed(id, generation, 'launch_transcript_restore_failed', result.plan);
        report.noteCode('launch_transcript_restore_failed');
        if (ws?.readyState === 1) {
          _wsSend(ws, JSON.stringify({ type: 'error', code: 'launch_transcript_restore_failed', message: 'Could not restore the local transcript backup.' }));
        }
        return null;
      }
    }
    clock.mark('restoreMs');
    await _awaitCodexMcpReadinessForPlan(id, result.plan, { source: 'create', announce: null });
    clock.mark('codexMcpMs');
    if (!(await installGithubLaunchersOrRefuse({ plan: result.plan, env: process.env, nodePath: process.execPath, refuse: (code) => { report.noteCode('github_launcher_install_failed'); _launchPlanCoordinator.markFailed(id, generation, 'github_launcher_install_failed', result.plan); recordSessionDiagnostic(id, 'github-launcher-install-failed', { code }); sendPreparedError(ws, { type: 'error', code: 'github_launcher_install_failed', message: 'Could not prepare the GitHub credential launcher for this session.' }); } }))) return null;
    // The resume-ready estimate is carried on the CREATE MESSAGE (`_resumeReadyEstimate`), exactly
    // like `_restoreSeedSnapshot` below -- never written onto `result.plan`. The plan is
    // deep-frozen by lib/launch-plan-pool.js's deepFreezePlan(), so `result.plan.X = ...` throws a
    // TypeError in this strict-mode module ("Cannot add property X, object is not extensible"), and
    // its identity is registered in `_trustedLaunchPlans` (lib/session-create/identity.js verifies
    // it by identity), so replacing it with a copy would break the trusted-plan check too.
    let resumeReadyEstimate = null;
    if (result.plan.resume) {
      const fileSizeBytes = result.plan.agentType === 'codex'
        ? Number(result.plan.resume?.rolloutInfo?.fileSize || 0)
        : Number(result.plan.resume?.preflight?.transcriptSize || 0);
      resumeReadyEstimate = await _resumeReadyEstimator.estimate({
        agentType: result.plan.agentType,
        fileSizeBytes,
      });
      // Marked only when an estimate really ran — a fresh create has no resume and
      // reads -1, which is exactly "this phase does not exist for this exit".
      clock.mark('estimateMs');
    }
    preparedMsg._resumeReadyEstimate = resumeReadyEstimate;
    if (needsRestoreSeedSnapshot) preparedMsg._restoreSeedSnapshot = restoreSeedSnapshot;
    if (!_launchPlanCoordinator.markSpawning(id, generation, result.plan)) return null;
    _trustedLaunchPlans.add(result.plan);
    const startupAttempt = _newPtyStartupAttempt(id);
    // The lead-chain clock for THIS create. It rides the create message to
    // provider-process.js, which hands it to resolveSubagentPick and prepareLeadWorkerProxy — the two
    // modules that span it. A create whose lead chain never ran records nothing, so `used()` is false
    // and no line is written.
    const leadChainClock = createLeadChainClock();
    let createError = null;
    try {
      await handleCreate(ws, {
        ...preparedMsg,
        _leadChainClock: leadChainClock,
        _preparedLaunchPlan: result.plan,
        _ptyStartupAttempt: startupAttempt,
      });
      // The last phase, marked the moment the awaited call RETURNS — provider
      // preparation, PTY spawn and the `created` send all live inside it, and both outcomes reach
      // here: a session object or null. A call that throws never returns, so it stays -1, like every
      // other phase whose await did not resolve (the rollback below logs its own code either way).
      clock.mark('providerMs');
    } catch (error) {
      createError = error;
    }
    // One `[create-lead]` line per create in which the lead chain ran — on BOTH
    // outcomes, so it sits after the try/catch and before the rollback below. `formatLeadChainLine`
    // never throws, and this is the only output this change adds: no frame, timer, code path or
    // return value changes.
    if (leadChainClock.used()) console.log(formatLeadChainLine({ id, agent: report.agent, clock: leadChainClock }));
    const created = getSession(id);
    const fullyOwned = !!created && (
      created.type === 'memda'
        // An ACP (dsh) session has no PTY to commit: its create path registers the row only after the
        // ACP handshake succeeded, and refuses with its own error frame otherwise.
        || created.transport === 'acp'
        || ptyStartupCommitComplete(created, startupAttempt)
    );
    if (createError || !fullyOwned) {
      const rollback = await _rollbackPtyStartupAttempt(
        startupAttempt,
        createError ? 'session-setup-threw' : 'session-setup-incomplete',
      );
      const code = createError
        ? String(createError.code || 'session_setup_failed')
        : 'session_setup_incomplete';
      report.noteCode(code);
      _launchPlanCoordinator.markFailed(id, generation, code, result.plan);
      recordSessionDiagnostic(id, 'session-create-rollback', {
        code,
        routeClosed: rollback.closed,
        rollbackCode: String(rollback.error?.code || ''),
        errorName: String(createError?.name || ''),
        message: String(createError?.message || '').replace(/[\r\n\t]+/g, ' ').slice(0, 200),
      });
      console.error(
        `[session-create] rolled back ${String(id).slice(0, 8)} `
        + `code=${code} routeClosed=${rollback.closed ? 1 : 0}`
        + (createError?.message
          ? ` error=${String(createError.message).replace(/[\r\n\t]+/g, ' ').slice(0, 200)}`
          : ''),
      );
      sendPreparedError(ws, {
        type: 'error',
        code,
        message: 'Terminal session setup did not complete. No background process was retained.',
      });
      return null;
    }
    // Only a create this handler fully owned, keyed by a client id, can be re-answered
    // later. A retry landing between the `created` frame and this line still finds the in-flight
    // entry above and gets `create_in_progress`.
    if (fingerprint && created && created.type !== 'memda') created._createFingerprint = fingerprint;
    return finalizeGithubLaunch({ service: getGithubSessionService ? getGithubSessionService() : null, sessionId: id, plan: result.plan, report: (event, detail) => recordSessionDiagnostic(id, event, detail), markLive: () => { if (_launchPlanCoordinator && typeof _launchPlanCoordinator.markLive === 'function') _launchPlanCoordinator.markLive(id, generation, result.plan); }, created });
  }

  return handleCreatePrepared;
}

module.exports = {
  createPreparedSessionCreate,
  // test seam: the in-flight ledger is process-local, so a test that
  // drives the real factory in-process asserts it drains through this accessor rather than reaching
  // into the module's internals.
  inflightCreateCount: () => _inflightCreates.size,
};
