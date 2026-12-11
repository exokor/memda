const S = require('../state');
const wsOutbound = require('./01-ws-outbound');
const handleMemda = require('./04-handle-memda');
const getHeadless = require('./08-get-headless');
const stateSync = require('./27-state-sync');
const sessionPayload = require('./44-session-payload');
const heartbeatToken = require('./46-heartbeat-token');
const apiInstance = require('./48-api-instance');
// The sanctioned liveness read (`getSession`, server-state.js) — never a raw session-map
// access. Required directly (the leaf module has no dependencies of its own) so the resume doors do not
// have to wait for server/init/02.js to publish `S.getSession`.
const { getSession } = require('../../server-state');
const crypto = require('crypto');
const os = require('node:os');



function _newPtyStartupAttempt(sessionId) {
  return {
    sessionId: String(sessionId || ''),
    ptyProcess: null,
    reservation: null,
    attached: false,
  };
}

async function _rollbackPtyStartupAttempt(
  attempt,
  reason = 'session-setup-failed',
  { retireRuntime = true } = {},
) {
  if (!attempt || !attempt.ptyProcess) { if (attempt && S.dshRuntime.isRunning(String(attempt.sessionId || ''))) await S.dshRuntime.stop(String(attempt.sessionId), { reason }); return { closed: true, error: null }; } // an ACP child must not outlive a rolled-back create
  const id = String(attempt.sessionId || '');
  const ptyProcess = attempt.ptyProcess;
  try { attempt.reservation?.abort?.(); } catch {}
  try { S._killSessionProcess({ id, ptyProcess }, 'spawn_rollback'); } catch {}
  try {
    await getHeadless._destroySession(id, reason, { retireRuntime });
    attempt.ptyProcess = null;
    attempt.reservation = null;
    return { closed: true, error: null };
  } catch (error) {
    const partial = S.sessions.get(id);
    if (partial && partial.ptyProcess === ptyProcess) {
      partial._closing = true;
      partial._lifecycleState = 'degraded';
      partial._ptyLifecycleAttached = false;
    }
    return { closed: false, error };
  }
}

// Thin NAMED wrapper: same signature, same call sites, same runtime reference; the entire
// implementation now lives in the module above.
async function handleCreatePrepared(ws, msg) {
  return S.preparedSessionCreate(ws, msg);
}

// A dsh child that dies on its own ends the tab the way a PTY exit does; a stop-driven exit is NOT reported (the kill path already told the client).
function _onDshChildExit(id, info) { S.dshPromptLane.onChildExit(id); // Nothing may stay parked once the child is gone
  const exited = S.sessions.get(id); if (exited) exited._acpProcess = null; if (info && info.intentional) return; // a dead child retires its delivery target
  const session = S.sessions.get(id);
  if (!session) return;
  session._exited = true; S.markDshRestartable(session); // An unexpected exit leaves the session in the map as a restartable deferred session -- the NEXT Send resumes the same ACP session (an intentional stop returned above).
  session._lifecycleState = 'exited';
  session.pid = null;
  const exitPayload = JSON.stringify({ type: 'exit', id, exitCode: info ? info.code : null, signal: info ? info.signal : null });
  for (const client of session.clients || []) if (client.readyState === 1) wsOutbound._wsSend(client, exitPayload);
  heartbeatToken.broadcastSessionList(true, { reason: 'dsh-exit' });
}

// The `created` frame in the native path's exact shape; a dsh session has no ptyProcess, so its pid is the ACP child's.
function _sendDshSessionCreated(ws, session, opts = {}) {
  if (!ws || ws.readyState !== 1) return false;
  wsOutbound._wsSend(ws, JSON.stringify(S.buildCreatedSessionPayload({
    sessionPayload: sessionPayload._sessionPayload(session, { lightweight: true, stormSafe: true }),
    session,
    id: session.id,
    pid: opts.pid,
    cwd: session.cwd || '',
    cmd: session.cmd || '',
    args: Array.isArray(session.args) ? session.args : [],
    branch: session.branch ?? null,
    createAgentType: session.agentType || S.detectAgentType(session.cmd || ''),
    projectDirName: null,
    getAgentCapabilities: S.getAgentCapabilities,
  })));
  return true;
}
async function handleCreate(ws, msg) {
  // createResumeAttempt's `startedAt`
  // (lib/resume-attempt-state.js) is stamped in _resumeLifecycleCoordinator.begin() below, AFTER
  // this function has already spawned the PTY — so firstByteMs/frameMs/durMs all measure from
  // roughly-spawn, not from the click, and nothing instruments the gap between entry here and
  // begin(). This does NOT change that (firstByteMs/frameMs/durMs keep their existing meaning —
  // downstream greps depend on them); it only captures the earliest server-side clock available
  // for _wakePhases.activationRequestedAt, the anchor _resumePhaseFields uses. A lazy-wake
  // activation (session-lifecycle.js) already stamps an earlier, more accurate anchor into
  // msg._wakePhases.activationRequestedAt before calling in here — that value wins below.
  if (S._ownerRecovery.rejectRequest(ws, msg)) return null; if (S.detectAgentType(String(msg?.cmd || '')) === 'opencode') await require('../../lib/opencode-cli').primeOpencodeLine(); // OpenCode argv is built on a known line; spawn re-asserts admission
  const _createIdentity = S.sessionCreateIdentity.prepareCreate(ws, msg);
  if (_createIdentity.handled) return _createIdentity.result;
  const {
    handleCreateStartedAt: _handleCreateStartedAt, id, ptyStartupAttempt,
    preparedLaunchPlan, launchParams: _launchParams,
  } = _createIdentity;
  let { cwd } = _createIdentity;
  let { cmd, args, _codexResumeCwdToHeal, _injectedSessionId, _approvalHookEnabled,
    _approvalHookToken, model_id, model_provider, title, label } = _launchParams;
  const { createAgentType, claudeResumeId, isResumeLaunch, restoreSeedSnapshot, cols, rows, env,
    requestedTitle, memdaResumeRequest, hasExplicitClientTitle, existingTitle } = _launchParams;
  // --- Memda session (no PTY) ---
  const agentType = msg.agentType || (cmd === 'memda' ? 'memda' : null);
  if (await S.sessionCreateStructured.createStructuredSession({
    agentType, cwd, id, launchParams: _launchParams, msg, preparedLaunchPlan, ws,
  })) return;
  // --- Duplicate-cwd warning ---
  const _providerPreparation = await S.sessionCreateProvider.prepareProviderSession({
    _approvalHookEnabled, _approvalHookToken, _codexResumeCwdToHeal, _handleCreateStartedAt,
    _injectedSessionId, _launchParams, agentType, args, claudeResumeId, cmd, cols, createAgentType,
    cwd, env, existingTitle, hasExplicitClientTitle, id, isResumeLaunch, label, model_id,
    model_provider, msg, preparedLaunchPlan, ptyStartupAttempt, requestedTitle, restoreSeedSnapshot,
    rows, title, memdaResumeRequest, ws,
  });
  if (_providerPreparation.handled) return _providerPreparation.result;
  const _providerState = _providerPreparation.providerState;
  if (!_providerState) return;
  ({ args } = _providerState);
  const { branch, ptyProcess, session, startupPersistence } = stateSync._stampSpawnAgentBundle(_providerState); if (ws && !msg?._wakePhases && session) session._ownerReclaimAt = Date.now(); // `ws` is the owner's own socket on an explicit create/resume; a lazy-wake activation (which sets `_wakePhases`) is CTM's own, never the owner's

      const _installedCreateRuntime = S.sessionCreateService.installProviderRuntime({
    createAgentType,
    id,
    ptyStartupAttempt,
    session,
  });
  return S.sessionCreateService.finalizeProviderSession(_installedCreateRuntime, {
    args, branch, cmd, createAgentType, cwd, existingTitle, hasExplicitClientTitle, id, model_id, model_provider, msg, preparedLaunchPlan, ptyProcess, session, startupPersistence, title, ws,
  });
}

function apiResumeCwd(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    let parsed;
    try {
      parsed = JSON.parse(body || '{}');
      // Reject non-object JSON before destructuring; null would reject this async handler.
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('resume-cwd body must be a JSON object');
      }
      // Validate before path resolution and error logging can attempt object-to-string conversion.
      for (const field of ['cwd', 'resumeId']) {
        if (parsed[field] !== undefined && typeof parsed[field] !== 'string') {
          throw new Error(`resume-cwd ${field} must be a string`);
        }
      }
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }
    const { cwd, resumeId } = parsed;
    const result = S.resolveResumeCwd(cwd || '');
    // A resume whose provider transcript still exists launches by id from the nearest
    // existing folder (lib/resume-preflight.js resolveClaudeResumeCwd), so the client
    // only asks where to restart when the transcript itself is gone. The ladder answers
    // off-thread; when it cannot answer, the client falls back to asking.
    let transcriptExists = false;
    if (result.missingWorktree && resumeId) {
      try {
        const agentRow = S.dbModule.getAgentSession(String(resumeId));
        // Known rows with no stored path can still recover through the provider's transcript lookup.
        if (agentRow) {
          const rung = await require('../../lib/resume-from-store-client').resolveResumeRungOffThread({
            dbPath: S.dbModule.getDbPath(),
            ctmSessionId: String(agentRow.ctm_session_id || resumeId),
            agentSessionId: String(resumeId),
            provider: String(agentRow.provider || ''),
            jsonlPath: String(agentRow.jsonl_path || ''),
            trashRoot: S.SESSION_TRANSCRIPT_TRASH_ROOT,
          });
          transcriptExists = rung && (rung.rung === 'native' || rung.rung === 'restore');
        }
      } catch (e) {
        console.warn(`[resume-cwd] transcript check failed for ${String(resumeId).slice(0, 8)}: ${e && e.message}`);
      }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...result, transcriptExists: !!transcriptExists }));
  });
}

function _resumeAgentTypeFromHints(...hints) {
  for (const hint of hints) {
    const text = String(hint || '').trim().toLowerCase();
    if (!text) continue;
    const normalized = S.normalizeAgentType(text);
    if (normalized) return normalized;
    if (/claude|anthropic/.test(text)) return 'claude';
    if (/codex|openai|gpt-|o[1345]/.test(text)) return 'codex';
    if (/gemini|google/.test(text)) return 'gemini';
    if (/cursor/.test(text)) return 'cursor';
  }
  return '';
}

function _firstResumeValue(...values) {
  for (const value of values) {
    const clean = String(value || '').trim();
    if (clean) return clean;
  }
  return '';
}

function _pickResumeAgent(identity, requestedAgentId, requestedAgentType) {
  const agents = Array.isArray(identity?.agents) ? identity.agents : [];
  const requested = String(requestedAgentId || '').trim();
  if (requested) {
    const match = agents.find((agent) => (
      agent?.agent_session_id === requested || agent?.provider_resume_id === requested
    ));
    if (match) return match;
  }
  if (requestedAgentType) {
    const match = agents.find((agent) => _resumeAgentTypeFromHints(agent?.provider) === requestedAgentType);
    if (match) return match;
  }
  return identity?.primaryAgent || agents[0] || null;
}

/**
 * Resolve the launch request for a
 * session id.
 * @param {object} payload
 * @param {{keepId?:boolean}} [options] `keepId:true` returns `id === identity.ctm_session_id` instead
 *   of a fresh UUID — what `resumeLaneRuntime` needs to relaunch a CLOSED lane under its OWN id (the
 *   same thing the UI's Recent Sessions → Resume does, public/js/core/session-commands.js:866). Every
 *   other field is unchanged, and the default (no options) keeps POST /api/sessions/resume
 *   byte-for-byte: a brand-new id every time.
 */
function _resolveResumeLaunchRequest(payload, options = {}) {
  const requestedSessionId = _firstResumeValue(payload.session_id, payload.sessionId, payload.id);
  const requestedAgentId = _firstResumeValue(payload.agent_session_id, payload.agentSessionId, payload.provider_resume_id, payload.providerResumeId);
  if (!requestedSessionId && !requestedAgentId) {
    return { ok: false, status: 400, error: 'session_id required' };
  }

  let identity = null;
  try {
    identity = S.dbModule.getSessionIdentity?.(requestedAgentId || requestedSessionId)
      || S.dbModule.getSessionIdentity?.(requestedSessionId)
      || null;
  } catch (e) {
    console.error('[resume] identity lookup error:', e.message);
  }
  if (!identity) {
    return { ok: false, status: 404, error: 'Session not found' };
  }

  const requestedAgentType = _resumeAgentTypeFromHints(payload.agent, payload.agent_type, payload.agentType, payload.provider);
  const agentRow = _pickResumeAgent(identity, requestedAgentId, requestedAgentType);
  const ctmRow = identity.ctm || {};
  const agentType = _resumeAgentTypeFromHints(
    requestedAgentType,
    agentRow?.provider,
    ctmRow.provider,
    payload.agent,
    payload.provider
  );
  if (!agentType || !S.canResumeAgent(agentType)) {
    return { ok: false, status: 400, error: `Session provider cannot be resumed${agentType ? `: ${agentType}` : ''}` };
  }

  // OpenCode never surfaces its session id to CTM and the async sweep may not have pinned it yet.
  // Resolve+pin the ses_… now (best-effort) and prefer it, so manual resume targets the exact session
  // (history replays) instead of falling back to `opencode --continue`.
  let opencodePinnedId = '';
  if (agentType === 'opencode') {
    try {
      const pinned = S.ensureOpencodeSessionPinned(String(identity.ctm_session_id || ctmRow.id || requestedSessionId || '').trim());
      if (pinned && pinned.sessionId) opencodePinnedId = String(pinned.sessionId);
    } catch { /* best-effort; falls back to --continue below */ }
  }

  const resumeSessionId = agentType === 'codex'
    ? _firstResumeValue(
        agentRow?.provider_resume_id,
        payload.provider_resume_id,
        payload.providerResumeId,
        agentRow?.agent_session_id,
        requestedAgentId,
        requestedSessionId
      )
    : _firstResumeValue(
        opencodePinnedId,
        agentRow?.agent_session_id,
        payload.agent_session_id,
        payload.agentSessionId,
        agentRow?.provider_resume_id,
        payload.provider_resume_id,
        payload.providerResumeId,
        requestedAgentId,
        requestedSessionId
      );
  const resumeSpec = S.getResumeSpec(agentType, resumeSessionId);
  if (!resumeSpec || !resumeSpec.cmd || !Array.isArray(resumeSpec.args)) {
    return { ok: false, status: 400, error: `No resume command is available for ${agentType}` };
  }

  const titleInfo = (() => {
    try { return S.dbModule.getSessionTitleNew(identity.ctm_session_id || ctmRow.id || requestedSessionId); }
    catch { return null; }
  })();
  const cwd = _firstResumeValue(payload.cwd, ctmRow.cwd, ctmRow.project_path, agentRow?.project_path, S.serverConfig.HOME)
    .replace(/^~/, S.serverConfig.HOME);
  const sourceTitle = _firstResumeValue(
    payload.title,
    titleInfo?.title,
    ctmRow.title,
    agentRow?.first_message,
    `Resume: ${String(resumeSessionId).slice(0, 8)}`
  ).replace(/\s+/g, ' ').slice(0, 120);

  return {
    ok: true,
    // `keepId` relaunches the SAME CTM session id; the default mints a new one (unchanged).
    id: options.keepId === true && (identity.ctm_session_id || ctmRow.id)
      ? String(identity.ctm_session_id || ctmRow.id)
      : crypto.randomUUID(),
    ctmSessionId: identity.ctm_session_id || ctmRow.id || '',
    resumeSessionId,
    agentType,
    cmd: resumeSpec.cmd,
    args: resumeSpec.args.slice(),
    cwd,
    title: sourceTitle,
    // The agent row this launch resolved from, so the transcript preflight can read the
    // provider's stored `jsonl_path`/`project_path` (the same inputs lib/launch-plan-worker.js
    // passes). Purely additive — every existing caller ignores it.
    agentRow: agentRow || null,
  };
}

// The banner's
// "Resume N sessions" control for a dead adopted host. Runs the SAME boot restore selector the
// coalesced host-death drain uses, with the boot cap overridden (policy `all:true`) but the boot
// ORDER intact. Same auth class as the other /api/sessions/* POSTs (lib/auth-rules.js).
function apiResumeDeferredSessions(req, res) {
  let body = '';
  req.on('data', (chunk) => { body += chunk; if (body.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    let payload = {};
    try { payload = JSON.parse(body || '{}'); } catch {
      handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'Invalid JSON body' });
      return;
    }
    const hostId = String((payload && payload.hostId) || '');
    if (!hostId) {
      handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'hostId required', code: 'HOST_ID_REQUIRED' });
      return;
    }
    try {
      const result = await S._hostDeathDrain.resumeDeferred(hostId);
      handleMemda.sendJsonResponse(res, 200, { ok: true, resumed: result.resumed, remaining: result.remaining });
    } catch (error) {
      S.errorSink.report('api:sessions-resume-deferred', error, { hostId });
      handleMemda.sendJsonResponse(res, 500, { ok: false, error: 'Could not resume deferred sessions' });
    }
  });
}

function apiResumeSession(req, res) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    try {
      let payload = {};
      try { payload = JSON.parse(body || '{}'); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON body' }));
        return;
      }
      const launch = _resolveResumeLaunchRequest(payload);
      if (!launch.ok) {
        res.writeHead(launch.status || 400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: launch.error || 'Could not resume session' }));
        return;
      }
      const ownerDecision = await apiInstance._sessionOwnerDecisionAsync(launch.ctmSessionId || launch.id);
      if (!ownerDecision.ok) {
        if (apiInstance._ownerDecisionInvalidRequest(ownerDecision)) return handleMemda.sendJsonResponse(res, 400, { ok: false, error: 'SESSION_ID_REQUIRED' });
        apiInstance._emitOwnerMismatchDiagnostic(ownerDecision);
      }
      // A session whose ORIGIN is a registered, REACHABLE machine is
      // resumed ON that machine. The box owns the session and its transcript, and this hub
      // has no local copy to launch from — the earlier code checked the local sessions Map and
      // 500'd ("Resume launch did not start"). The forward is a create carrying the resume
      // args through the EXISTING allowlist; not registered / not reachable keeps today's flow,
      // byte-for-byte (resumeMachineFor returns null).
      const resumeMachine = S.remoteMachineCatalog.resumeMachineFor(launch.ctmSessionId || launch.id);
      if (resumeMachine) {
        const forwarded = await S.remoteMachineCatalog.forwardResumeOnMachine({ launch, machine: resumeMachine });
        if (!forwarded.ok) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            error: `Machine ${resumeMachine.displayName || require('../../lib/machine-owner-label').machineOwnerName(resumeMachine.instanceId, { fallback: 'another machine' })} could not start this resume`, // the name through the ONE policy; `machine` keeps the id
            code: forwarded.code || 'machine_unreachable',
            machine: resumeMachine.instanceId,
            machineName: resumeMachine.displayName || '',
          }));
          return;
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          id: forwarded.sessionId,
          tab_id: forwarded.sessionId,
          source_ctm_session_id: launch.ctmSessionId,
          session_id: launch.resumeSessionId,
          agent: launch.agentType,
          cwd: launch.cwd,
          title: launch.title,
          machine: resumeMachine.instanceId,
          machineName: resumeMachine.displayName || '',
        }));
        return;
      }
      await handleCreatePrepared(null, {
        id: launch.id,
        title: launch.title,
        label: launch.title,
        cmd: launch.cmd,
        args: launch.args,
        cwd: launch.cwd,
        _skipProjectConfig: true,
      });
      if (!S.sessions.has(launch.id)) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Resume launch did not start. Check the source transcript and provider CLI.' }));
        return;
      }
      // The owner's own Resume — the session is live under its id, so
      // stamp the act the closer reads. `resumeLaneRuntime` (the program's own relaunch) does NOT come
      // through this door: it calls `createSession(null, …)`, so only an owner request lands here.
      const _resumedSession = S.sessions.get(launch.id); if (_resumedSession) _resumedSession._ownerReclaimAt = Date.now();
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        id: launch.id,
        tab_id: launch.id,
        source_ctm_session_id: launch.ctmSessionId,
        session_id: launch.resumeSessionId,
        agent: launch.agentType,
        cwd: launch.cwd,
        title: launch.title,
      }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
}

/**
 * The resume id inside a provider's resume argv (`['--resume', id]` for claude,
 * `['resume', id]` for codex). '' when the argv carries none.
 */
function _resumeIdFromArgs(args) {
  if (!Array.isArray(args)) return '';
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === '--resume' || args[i] === '-r' || args[i] === 'resume') {
      const next = String(args[i + 1] || '');
      if (next && !next.startsWith('-')) return next;
    }
  }
  return '';
}

/**
 * Prove a resolved resume target's transcript before the closed-lane relaunch
 * spawns. `resumeLaneRuntime`/`resumeEmRuntime` were the only resume doors without this check, so a
 * stale id reached Claude Code's conversation picker instead of a typed refusal.
 *
 * Runs ONLY for a launch that names claude/codex AND resolves a resume id; every other provider (and
 * a launch with no id) answers ok without touching the filesystem. NEVER throws: a preflight that
 * errors is not a proven absence, so it leaves the launch to proceed exactly as before.
 *
 * Only the TRANSCRIPT-ABSENCE codes refuse (a proven dead id). Every other non-ok code — the CLI
 * probe's `agent_cli_not_found`/`agent_cli_updating`/`agent_disabled`, or anything else — is reported
 * and then IGNORED: `validateResumeTarget` runs the CLI probe with the server process env (no
 * `agentCliOpts` here, unlike lib/launch-plan-worker.js), so a missing `claude` on the server's PATH
 * must never falsely refuse a relaunch whose transcript is present. A false refusal is worse than the
 * stale-id bug this gate exists for.
 */
const RESUME_TRANSCRIPT_ABSENCE_CODES = new Set(['missing_claude_transcript', 'missing_codex_rollout']);

function _resumeLaunchPreflight(launch, deps = {}) {
  const agentType = String((launch && launch.agentType) || '').trim();
  if (agentType !== 'claude' && agentType !== 'codex') return { ok: true };
  const resumeId = _firstResumeValue(
    launch && launch.resumeSessionId,
    launch && launch.resumeId,
    _resumeIdFromArgs(launch && launch.args),
  );
  if (!resumeId) return { ok: true };
  const validate = typeof deps.validateResumeTarget === 'function'
    ? deps.validateResumeTarget
    : require('../../lib/resume-preflight').validateResumeTarget;
  const agentRow = (launch && launch.agentRow) || null;
  let result;
  try {
    result = validate({
      agentType,
      resumeId,
      cwd: _firstResumeValue(launch && launch.cwd),
      jsonlPath: _firstResumeValue(launch && launch.jsonlPath, agentRow && agentRow.jsonl_path),
      projectPath: _firstResumeValue(
        launch && launch.projectPath,
        agentRow && agentRow.project_path,
        agentRow && agentRow.cwd,
      ),
      agentRow,
      homeDir: _firstResumeValue(launch && launch.homeDir) || os.homedir(),
      claudeConfigDir: launch && launch.claudeConfigDir != null
        ? String(launch.claudeConfigDir)
        : ((S.serverConfig && S.serverConfig.CLAUDE_CONFIG_DIR) || ''),
      codexRolloutPath: _firstResumeValue(launch && launch.codexRolloutPath),
      agentCliOpts: launch && launch.agentCliOpts,
    }) || { ok: true };
  } catch (error) {
    // HANDLE: a preflight that throws is not a proven absence — the relaunch proceeds as before.
    console.warn('[resume] transcript preflight failed:', (error && error.message) || error);
    return { ok: true };
  }
  if (result.ok === false && !RESUME_TRANSCRIPT_ABSENCE_CODES.has(result.code)) {
    // A non-transcript refusal is not proof the id is dead — a missing/degraded CLI is an environment
    // condition, not an absent transcript. Warn and let the relaunch proceed.
    console.warn(`[resume] transcript preflight answered ${result.code}; proceeding with the relaunch`);
    return { ok: true };
  }
  return result;
}

/**
 * Relaunch a CLOSED lane session under
 * its OWN id.
 *
 * A closed lane's session is gone from `S.sessions`, so `lane_resume` cannot wake it — it must
 * be LAUNCHED again, exactly as the UI's Recent Sessions → Resume launches one: the provider's resume
 * command for the lane's transcript (`_resolveResumeLaunchRequest({session_id}, {keepId:true})`, so the
 * CTM id never moves), the lane's own argv from `buildLaneArgv` (model, effort, Codex posture, the arm
 * window), and `markProgramLaneSpawn` before the create so the relaunched lane is a LANE, not a plain
 * lead. The lane binding, its membership and its ticket never change.
 *
 * I/O only through the injected deps — the same discipline lib/program/lane-launch.js has — so a test
 * can drive it without a PTY; production passes none of them.
 *
 * An ADOPTED lane (the adopt door, lib/program/program-ops.js#adoptLocalSession, writes its row WITHOUT
 * a `harness` and with an EMPTY `model_choice`) is served by the same call: the harness is derived from
 * the resolved transcript's agent through the INVERSE of `HARNESS_AGENT`, and the model step is SKIPPED
 * (`keepLaunchModel: true`) because there is no recorded choice to place. A harness that IS recorded and
 * names nothing (`foo-cli`) is still refused `resume_launch_failed`.
 *
 * `input.route` is the lane's recorded ROUTE and rides the create
 * message as `_launchLeadRoute` — the ONE own-property the spawn path reads before its stored
 * `session_lead_route` row (lib/session-create/provider-process/parts/01-read-codex.js:176): an OBJECT
 * runs the lead on that provider route, `null` is an EXPLICITLY NATIVE choice (the stored row is
 * ignored, the proxy env dropped), and an ABSENT key leaves the launch to that stored row. The caller
 * (lib/program/lane-close.js#relaunchClosedLane) decides which of the three; a lane that recorded no
 * model passes none at all.
 *
 * @param {{ctmSessionId:string, harness:string|null, model:string|null, effort?:string|null, ticketId:string,
 *          route?:string|null, launchPrompt?:string|null}} input
 *   `launchPrompt` is the positional the restarted process is woken with
 *   (lib/program/lane-launch.js#laneResumePrompt); omitted, the resume argv is exactly what it was.
 * @param {{resolveLaunch?:Function, createSession?:Function, gitCommonDirOf?:Function, markProgramLaneSpawn?:Function}} [deps]
 * @returns {Promise<{ok:true, id:string} | {ok:false, code:'resume_no_transcript'|'resume_launch_failed', message:string}>}
 */
async function resumeLaneRuntime(input = {}, deps = {}) {
  const ctmSessionId = String(input.ctmSessionId == null ? '' : input.ctmSessionId).trim();
  const ticketId = String(input.ticketId == null ? '' : input.ticketId).trim();
  const harness = String(input.harness == null ? '' : input.harness).trim();
  const model = String(input.model == null ? '' : input.model).trim();
  const effort = input.effort == null || input.effort === '' ? null : input.effort;
  // The relaunch prompt (lib/program/lane-launch.js#laneResumePrompt). Absent for an ordinary resume;
  // when present it rides the argv as the CLI's positional, appended LAST by `buildLaneArgv`, so the
  // restarted process wakes with its brief and files a report instead of sitting at an empty composer.
  const launchPrompt = input.launchPrompt == null || input.launchPrompt === '' ? null : String(input.launchPrompt);
  // The three-way route: an own key with a non-empty value is the routed target, an own key with
  // `null`/'' is the explicit native choice, and NO key at all leaves `_launchLeadRoute` off the create
  // message so the spawn path resolves the session's own stored row. `undefined` is the sentinel for
  // "the caller said nothing" — never written as a value.
  const launchRoute = input.route === undefined ? undefined
    : input.route === null || input.route === '' ? null
      : typeof input.route === 'object' ? input.route
        : { routeId: String(input.route), model, display: model };
  if (!ctmSessionId) {
    return { ok: false, code: 'resume_no_transcript', message: 'This lane has no session id to relaunch.' };
  }
  // The SAME resolver POST /api/sessions/resume uses, told to keep the lane's id. A 404 / a
  // provider that cannot resume is the one refusal this door adds: resume_no_transcript.
  const resolveLaunch = typeof deps.resolveLaunch === 'function' ? deps.resolveLaunch : _resolveResumeLaunchRequest;
  const launch = resolveLaunch({ session_id: ctmSessionId }, { keepId: true });
  if (!launch || !launch.ok) {
    return {
      ok: false,
      code: 'resume_no_transcript',
      message: String((launch && launch.error) || `No resumable transcript for ${ctmSessionId}.`),
    };
  }
  // This was the only resume door with no transcript preflight, so a stale id used
  // to reach Claude Code's conversation picker. Prove the target HERE, before anything is built or
  // spawned; the refusal keeps this door's own shape and `argv` stays exactly `['--resume', id]`.
  const resumePreflight = _resumeLaunchPreflight(launch, deps);
  if (resumePreflight.ok === false) {
    return {
      ok: false,
      code: 'resume_no_transcript',
      message: String(resumePreflight.message || `No resumable transcript for ${ctmSessionId}.`),
      preflight_code: resumePreflight.code,
    };
  }
  const laneLaunch = require('../../lib/program/lane-launch');
  const leadPolicy = require('../../lib/lead-session-policy');
  // A lane row may carry NO harness (an adopted lane), and the resolved transcript's agent is then
  // the only truth: 'claude' -> 'claude-code', 'codex' -> 'codex-cli', read through the ONE inverse
  // table. A recorded harness is used verbatim, so a non-empty unknown one still reaches
  // `buildLaneArgv`'s `unsupported_harness` refusal below.
  const resolvedHarness = harness
    || laneLaunch.AGENT_HARNESS[String(launch.agentType || '').trim()]
    || '';
  const agent = laneLaunch.HARNESS_AGENT[resolvedHarness] || launch.agentType || '';
  const resolveGitCommonDir = typeof deps.gitCommonDirOf === 'function' ? deps.gitCommonDirOf : laneLaunch.gitCommonDirOf;
  const built = laneLaunch.buildLaneArgv({
    harness: resolvedHarness, model, effort, args: launch.args, ticketId,
    // The relaunch keeps whatever model the transcript launch already carries when the lane
    // recorded none — an empty model is not a reason to refuse a lane that never chose one.
    keepLaunchModel: true,
    // The relaunch prompt, LAST — after `launch.args` (the provider's own `resume <id>` /
    // `--resume <id>`) and every flag this builder places. Both harnesses take it: `codex resume
    // [OPTIONS] [SESSION_ID] [PROMPT]` and `claude [options] [command] [prompt]`.
    launchPrompt,
    gitCommonDir: agent === 'codex' ? await resolveGitCommonDir(launch.cwd) : '',
  });
  if (!built.applied) {
    return { ok: false, code: 'resume_launch_failed', message: `Could not place the model flag: ${built.reason}` };
  }
  // Remember the id as a program LANE before its spawn, so the
  // relaunched lane gets this ticket's arm window instead of a plain lead's.
  const markSpawn = typeof deps.markProgramLaneSpawn === 'function' ? deps.markProgramLaneSpawn : leadPolicy.markProgramLaneSpawn;
  markSpawn(ctmSessionId, { ticketId });
  const createSession = typeof deps.createSession === 'function' ? deps.createSession : handleCreatePrepared;
  try {
    await createSession(null, {
      id: ctmSessionId,
      cmd: launch.cmd,
      args: built.args,
      cwd: launch.cwd,
      title: launch.title,
      label: launch.title,
      _skipProjectConfig: true,
      // Routed → the one-shot target object; explicitly native → `null` (drop the stored row's
      // proxy env); no key at all → nothing here, so the launch keeps its transcript's own route.
      ...(launchRoute === undefined ? {} : { _launchLeadRoute: launchRoute }),
    });
  } catch (error) {
    // HANDLE: a create that throws is a refused relaunch (the lane stays ended and the EM is told).
    return { ok: false, code: 'resume_launch_failed', message: String((error && error.message) || error) };
  }
  if (!S.sessions.has(ctmSessionId)) {
    return {
      ok: false,
      code: 'resume_launch_failed',
      message: 'Resume launch did not start. Check the source transcript and provider CLI.',
    };
  }
  return { ok: true, id: ctmSessionId };
}

/**
 * Relaunch a program's
 * CLOSED EM (main) session under its OWN CTM id.
 *
 * It is `resumeLaneRuntime` MINUS the two lane-only steps: the provider argv is the plain resume argv
 * the transcript resolves to — never `buildLaneArgv` (no model/effort/arm-window placement) and never
 * `markProgramLaneSpawn` (the EM is a lead, and the program's identity is the DB rows, not a marker).
 * The id the resolver hands back must be the one asked for (`keepId:true`); anything else means the
 * resume would leave the program EM-less, so it is refused `resume_id_moved` rather than accepted.
 *
 * I/O only through the injected deps (the same discipline resumeLaneRuntime has), so a test drives it
 * without a PTY; production passes none of them. Liveness is read through `server-state.js#getSession`
 * — the sanctioned read — never the raw session map.
 *
 * @param {{ctmSessionId:string}} input
 * @param {{resolveLaunch?:Function, createSession?:Function, isLive?:Function}} [deps]
 * @returns {Promise<{ok:true, id:string} | {ok:false, status:number, code:string, error:string}>}
 */
async function resumeEmRuntime(input = {}, deps = {}) {
  const ctmSessionId = String(input.ctmSessionId == null ? '' : input.ctmSessionId).trim();
  if (!ctmSessionId) {
    return { ok: false, status: 400, code: 'resume_launch_failed', error: 'This program has no main session id to relaunch.' };
  }
  const resolveLaunch = typeof deps.resolveLaunch === 'function' ? deps.resolveLaunch : _resolveResumeLaunchRequest;
  const launch = resolveLaunch({ session_id: ctmSessionId }, { keepId: true });
  if (!launch || !launch.ok) {
    return {
      ok: false,
      status: (launch && launch.status) || 400,
      code: 'resume_launch_failed',
      error: (launch && launch.error) || `No resumable transcript for ${ctmSessionId}.`,
    };
  }
  // `keepId:true` is what makes this the program's EM. An id that moved would leave the head
  // EM-less and mint an un-membered duplicate, so it is a refusal, never a launch to be tidied later.
  if (String(launch.id) !== ctmSessionId) {
    return { ok: false, status: 500, code: 'resume_id_moved', error: 'resume did not keep the session id' };
  }
  // The same transcript gate as the lane relaunch, before the EM is spawned. The
  // refusal keeps this door's own `{status, code, error}` shape and carries `message`/`preflight_code`.
  const resumePreflight = _resumeLaunchPreflight(launch, deps);
  if (resumePreflight.ok === false) {
    const message = String(resumePreflight.message || `No resumable transcript for ${ctmSessionId}.`);
    return { ok: false, status: 400, code: 'resume_no_transcript', error: message, message, preflight_code: resumePreflight.code };
  }
  const createSession = typeof deps.createSession === 'function' ? deps.createSession : handleCreatePrepared;
  await createSession(null, {
    id: launch.id,
    cmd: launch.cmd,
    args: launch.args,
    cwd: launch.cwd,
    title: launch.title,
    label: launch.title,
    _skipProjectConfig: true,
  });
  const isLive = typeof deps.isLive === 'function' ? deps.isLive : (id) => !!getSession(id);
  return isLive(launch.id)
    ? { ok: true, id: launch.id }
    : { ok: false, status: 500, code: 'resume_launch_failed', error: 'Resume launch did not start. Check the source transcript and provider CLI.' };
}

exports._newPtyStartupAttempt = _newPtyStartupAttempt;
exports._rollbackPtyStartupAttempt = _rollbackPtyStartupAttempt;
exports.handleCreatePrepared = handleCreatePrepared;
exports._onDshChildExit = _onDshChildExit;
exports._sendDshSessionCreated = _sendDshSessionCreated;
exports.handleCreate = handleCreate;
exports.apiResumeCwd = apiResumeCwd;
exports._resumeAgentTypeFromHints = _resumeAgentTypeFromHints;
exports._firstResumeValue = _firstResumeValue;
exports._pickResumeAgent = _pickResumeAgent;
exports._resolveResumeLaunchRequest = _resolveResumeLaunchRequest;
// The closed-lane relaunch — the injected dep of lib/program/program-ops.js#laneResume
// (wired at server/init/14.js).
exports.resumeLaneRuntime = resumeLaneRuntime;
// The program EM's own relaunch — the injected dep of
// lib/program/program-ops.js#emResume (wired at server/init/14.js, beside resumeLaneRuntime above).
exports.resumeEmRuntime = resumeEmRuntime;
exports.apiResumeDeferredSessions = apiResumeDeferredSessions;
exports.apiResumeSession = apiResumeSession;
