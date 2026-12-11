'use strict';
const crypto = require('node:crypto');
const fsp = require('node:fs').promises;
const S = require('../state');
// the soft em_lane_work notice the
// delegate 201 gains for a program EM caller. Required here (not through the split init files) because
// only this part's route asks the question.
const { emLaneWorkField } = require('../../../program/em-lane-work');
// a dsh lead's OWN routed pair (the inherit-lead rung's input); never the route token.
const { dshLeadPair } = require('../dsh-lead-pair');
// the loopback test the delegate
// route applies to an ext: caller. The evidence itself is verified inside checkCallerAuthority.
// `resolveDelegateLead` is the resolver the lifecycle verbs use -- today's CTM resolver
// first, then an ext: id (which additionally needs a loopback socket), so no other reader of
// `resolveParentCtmSessionId` ever sees an ext: id.
const { isLoopbackRemote, resolveDelegateLead, parseExternalLeadId } = require('../../../session-create/external-lead');
// the wait/status
// payload shaper -- a slim non-terminal answer and one report delivery per worker generation.
const waitPayload = require('../../../session-create/wait-payload');
// The worker-status read payload and its delivery stamps moved to ./03-functions.js (file-size
// headroom, file-size cap); this part calls and re-exports them. CTM_WORKER_WAIT_REAP_ONCE
// and its accessor travelled with them -- every gate that reads the switch sits in that group -- so the
// whole-set wait below reaches the switch as functions3.reapOnceEnabled().
const functions3 = require('./03-functions');
// The ONE process-exit truth, so this route's worker_terminal test can never disagree with resume/stop/status. Direct require (the split `S` is a generated empty object); this file is at its line cap, so the require replaces one of the blank lines below.
const { workerProcessExited } = require('../../../session-create/worker-observability');
const WORKER_WAIT_MIN_MS = 1000;
const WORKER_WAIT_MAX_MS = 540000;

function configure({
  _perfWrap,
  apiRecentSessions,
  apiSmartRoutingSessions,
  apiSmartRoutingRoute,
  apiSessionAttentionDismiss,
  apiSessionStandup,
  apiStandupSearch,
  apiSessionsGitStatus,
  apiSessionPromptVersion,
  apiSessionPrompts,
  apiSessionMessageContent,
  apiSessionMessages,
  apiSessionRuntimeDiagnostics,
  apiSessionScrollbackArchive,
  apiSessionHistoryWindow,
  apiSessionPaintedRows,
  apiSessionExport,
  apiDeleteSession,
  apiTruncateSession,
  apiSessionStar,
  apiCleanEmptySessions,
  _runReadPoolOp,
  dbModule,
  serverConfig,
  runSessionIntegrityOnDbOwner,
  apiSessionSearch,
  apiSessionSearchStatus,
  apiAiSearch,
  apiAnalyzeSessions,
  apiGetAnalysis,
  apiGenerateTitles,
  apiRenameSession,
  apiResumeCwd,
  apiBestOfLaunch,
  apiBestOfList,
  apiBestOfGroup,
  sendJsonResponse,
  apiSessionWorkspace,
  apiResumeSession,
  apiResumeDeferredSessions,
  apiSessionPark,
  apiSessionPin,
  apiSessionWake,
  apiSessionRevive,
  apiAttachSession,
  getSession,
  fs,
  // the data dir the wait handlers'
  // armed-marker evidence is read under. Absent in production, where lib/session-create/lead-wake.js
  // resolves the SAME dir worker-watch.js writes (lib/data-dir.js#getDataDir); the route tests inject
  // their own so no test ever reads the real data dir.
  stateDir,
  hostedWorkspaceBindings,
  recordSessionDiagnostic,
  // the program-membership reader lib/program/em-lane-work.js asks through. Absent in
  // production, where that module binds the process's own db module lazily (its effectiveDeps);
  // injected by the route tests, exactly as lib/program/membership.js:195 already allows.
  programContextFor,
  // the owner-words reader the
  // override-basis gate attests an `owner_words` override with. It rides this bag ON PURPOSE -- the gate
  // must not require lib/api/session-asks.js itself (that edge newly hub-ifies tools/test-broker-context.js;
  // see lib/api/sessions/init/01.js), and production binds the value in server/init/14.js's configure bag.
  ownerEvidence,
  _injectSessionInterrupt,
  readJsonRequestBody,
  resolveWorkflowRoutingPolicy,
  ctmWorkflowRouting,
  setupQueueForSession,
  queueEngine,
  requestMemdaData,
  submitPromptToSession,
  submitRootPromptHttp,
  captureRootPromptHttpScope,
  delegateWorker,
  oauthProxySupervisor,
  leadModelSwitch,
  nativeSubagentRuntime,
  nativeReviewCursorSecret,
  // the three deps the session-group API reads from this
  // bag — the same-owner kill frame (`phandleKill.handleKillAsync(ws, msg)`) and the session-list broadcast
  // pair every sibling session write fires.
  closeSession,
  broadcastSessionList,
  broadcastDataChanged,
  invalidateStarredIdsCache, // session groups a join that clears a Recent star busts this cache
} = {}) {
  S._deps = {
    _perfWrap,
    apiRecentSessions,
    apiSmartRoutingSessions,
    apiSmartRoutingRoute,
    apiSessionAttentionDismiss,
    apiSessionStandup,
    apiStandupSearch,
    apiSessionsGitStatus,
    apiSessionPromptVersion,
    apiSessionPrompts,
    apiSessionMessageContent,
    apiSessionMessages,
    apiSessionRuntimeDiagnostics,
    apiSessionScrollbackArchive,
    apiSessionHistoryWindow,
    apiSessionPaintedRows,
    apiSessionExport,
    apiDeleteSession,
    apiTruncateSession,
    apiSessionStar,
    apiCleanEmptySessions,
    _runReadPoolOp,
    dbModule,
    serverConfig,
    runSessionIntegrityOnDbOwner,
    apiSessionSearch,
    apiSessionSearchStatus,
    apiAiSearch,
    apiAnalyzeSessions,
    apiGetAnalysis,
    apiGenerateTitles,
    apiRenameSession,
    apiResumeCwd,
    apiBestOfLaunch,
    apiBestOfList,
    apiBestOfGroup,
    sendJsonResponse,
    apiSessionWorkspace,
    apiResumeSession,
    apiResumeDeferredSessions,
    apiSessionPark,
    apiSessionPin,
    apiSessionWake,
    apiSessionRevive,
    apiAttachSession,
    getSession,
    fs,
    stateDir,
    hostedWorkspaceBindings,
    recordSessionDiagnostic,
    // the program-membership reader lib/program/em-lane-work.js asks through. Absent in
    // production, where that module binds the process's own db module lazily (its effectiveDeps);
    // injected by the route tests, exactly as lib/program/membership.js:195 already allows.
    programContextFor,
    // the override-basis gate's owner-words reader (see the configure() destructure above).
    ownerEvidence,
    _injectSessionInterrupt,
    readJsonRequestBody,
    resolveWorkflowRoutingPolicy,
    ctmWorkflowRouting,
    setupQueueForSession,
    queueEngine,
    requestMemdaData,
    submitPromptToSession,
    submitRootPromptHttp,
    captureRootPromptHttpScope,
    delegateWorker,
    oauthProxySupervisor,
    leadModelSwitch,
    nativeSubagentRuntime,
    nativeReviewCursorSecret,
    // read by lib/api/session-groups.js through this bag (`_dep('closeSession' | 'broadcastSessionList' | 'broadcastDataChanged')`).
    closeSession,
    broadcastSessionList,
    broadcastDataChanged,
    invalidateStarredIdsCache,
  };
}

// Verbatim move of the legacy /api/sessions/integrity inline body.
function handleSessionsIntegrity(req, res) {
  return S._deps._runReadPoolOp('sessionIntegrityDetect', { dbPath: S._deps.dbModule.getDbPath() }, {
    timeoutMs: Math.max(60 * 1000, Number(S._deps.serverConfig.CTM_SESSION_INTEGRITY_DETECT_TIMEOUT_MS || 3 * 60 * 1000)),
  }).then((detected) => {
    const result = {
      issues: Array.isArray(detected?.issues) ? detected.issues : [],
      recovery: null,
      crossLinks: Array.isArray(detected?.crossLinks) ? detected.crossLinks : [],
      relinkRecovery: null,
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  }).catch((error) => {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' });
    res.end(JSON.stringify({ deferred: true, error: error?.message || String(error) }));
  });
}

// Verbatim move of the legacy /api/sessions/integrity/fix inline body.
function handleSessionsIntegrityFix(req, res) {
  return S._deps.runSessionIntegrityOnDbOwner().then((result) => {
    const unavailable = !!result?.skipped;
    res.writeHead(unavailable ? 503 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  }).catch((error) => {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' });
    res.end(JSON.stringify({ deferred: true, error: error?.message || String(error) }));
  });
}

// Verbatim move of the legacy /api/sessions/relink-audit inline body.
function handleSessionsRelinkAudit(req, res) {
  return S._deps._runReadPoolOp('auditRelink', { dbPath: S._deps.dbModule.getDbPath() }, {
    timeoutMs: Math.max(30 * 1000, Number(S._deps.serverConfig.CTM_RELINK_AUDIT_READPOOL_TIMEOUT_MS) || 2 * 60 * 1000),
  }).then((result) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  }).catch((error) => {
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '5' });
    res.end(JSON.stringify({ deferred: true, error: error?.message || String(error) }));
  });
}

// Verbatim move of the legacy /api/sessions/repoint inline body.
function handleSessionsRepoint(req, res) {
  let body = '';
  req.on('data', (chunk) => { body += chunk; if (body.length > 100_000) req.destroy(); });
  req.on('end', () => {
    try {
      const data = body ? JSON.parse(body) : {};
      const sessionId = String(data.sessionId || data.session_id || data.id || '').trim();
      const targetPath = String(data.path || data.cwd || '').trim();
      const logicalId = String(data.logicalId || data.logical_id || '').trim();
      const relPath = String(data.relPath || data.rel_path || '').trim();
      if (!sessionId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'session_id_required' }));
        return;
      }
      if (!targetPath && !logicalId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'path_or_logical_id_required' }));
        return;
      }
      let cwd = targetPath;
      if (!cwd && logicalId) {
        const identity = S._deps.dbModule.getOrCreateInstanceIdentity?.({
          fallbackInstanceId: S._deps.serverConfig.CTM_INSTANCE_ID || '',
          hostname: S._deps.serverConfig.HOSTNAME,
          port: S._deps.serverConfig.PORT,
        });
        const bindings = S._deps.dbModule.listHostedWorkspaceBindings?.(identity?.instance_id || '') || [];
        const remap = S._deps.hostedWorkspaceBindings.remapWorkspacePath({ logicalId, relPath }, bindings);
        if (!remap.ok) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: remap.reason || 'binding_not_available' }));
          return;
        }
        cwd = remap.path;
      }
      if (cwd && !S._deps.fs.existsSync(cwd)) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'path_not_found', path: cwd }));
        return;
      }
      const row = S._deps.dbModule.repointStartupTaskWorkspace?.(sessionId, { cwd, logicalId, relPath }) || null;
      const session = S._deps.getSession(sessionId);
      if (session) {
        session.cwd = cwd || session.cwd;
        session.worktree_path = cwd || session.worktree_path || null;
        if (session._restoreTask) {
          session._restoreTask.cwd = cwd || session._restoreTask.cwd;
          session._restoreTask.workspace_logical_id = logicalId || session._restoreTask.workspace_logical_id || '';
          session._restoreTask.workspace_rel_path = relPath || session._restoreTask.workspace_rel_path || '';
        }
      }
      S._deps.recordSessionDiagnostic(sessionId, 'workspace-repointed', {
        cwd,
        logicalId,
        relPath,
        source: 'api',
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionId, cwd, logicalId, relPath, startupTask: row }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message || 'repoint_failed' }));
    }
  });
}

// Verbatim move of the legacy POST /api/sessions/:id/interrupt inline body.
function handleSessionInterrupt(res, sessionId) {
  const result = S._deps._injectSessionInterrupt(S._deps.getSession(sessionId), 'api');
  return S._deps.sendJsonResponse(res, result.ok ? 200 : 409, result);
}

// Verbatim move of the legacy POST /api/sessions/:id/workflow-(match|route|outcome)
// inline body.
async function handleSessionWorkflow(req, res, sessionId, action) {
  try {
    const body = await S._deps.readJsonRequestBody(req, { limitBytes: 256 * 1024 });
    if (!S._deps.resolveWorkflowRoutingPolicy(process.env).codingAgents) {
      if (action === 'match') {
        return S._deps.sendJsonResponse(res, 200, {
          action: 'none',
          matched: false,
          disabled: true,
          reason: 'coding_agent_workflow_routing_disabled',
        });
      }
      return S._deps.sendJsonResponse(res, 409, {
        error: 'Coding-agent workflow routing is disabled',
        code: 'coding_agent_workflow_routing_disabled',
      });
    }
    const common = {
      sessionId,
      prompt: body.prompt,
      getSession: (id) => S._deps.getSession(id),
      requestMemdaData: async (pathname, options) => {
        try { return await S._deps.requestMemdaData(pathname, options, 10000); }
        catch (error) { if (!error.status) error.status = 503; throw error; }
      },
    };
    if (action === 'match') {
      const result = await S._deps.ctmWorkflowRouting.matchStructuredPrompt({
        ...common, decisionId: body.decisionId || '',
      });
      return S._deps.sendJsonResponse(res, 200, result);
    }
    if (action === 'outcome') {
      const result = await S._deps.ctmWorkflowRouting.recordWorkflowOutcome({
        ...common,
        workflowId: body.workflowId,
        outcome: body.outcome,
        decisionId: body.decisionId,
      });
      return S._deps.sendJsonResponse(res, 200, result);
    }
    const result = await S._deps.ctmWorkflowRouting.queueWorkflowRoute({
      ...common,
      workflowId: body.workflowId,
      confirmed: body.confirmed === true,
      decisionId: body.decisionId || '',
      queueItemId: body.queueItemId || '',
      cwd: body.cwd || '',
      setupQueue: S._deps.setupQueueForSession,
      queueEngine: S._deps.queueEngine,
    });
    return S._deps.sendJsonResponse(res, 202, result);
  } catch (error) {
    const status = Number(error && error.status)
      || (error && error.message === 'request_body_too_large' ? 413 : 400);
    return S._deps.sendJsonResponse(res, status, {
      error: error && error.message ? error.message : 'Workflow routing failed',
    });
  }
}

// Caller door the caller-context routes (delegate, worker-resume, worker-stop, the
// single-worker wait with wait_ms, and the whole-set wait) require the runtime bearer
// `Authorization: Bearer <token>` EVEN for loopback auto-admin callers -- a session or
// thread id is a claim, not authentication (MCP security best practices: unidentified →
// 401). Memda already sends this bearer on every CTM call (packages/agent/memory/ctm-context-
// client.js), so real leads are unaffected; a raw curl from any process on the box is not.
// The loopback auto-admin of lib/auth-context.js stays untouched for every OTHER route.
// Returns true when the caller may proceed; on refusal responds 401
// { error: 'caller_unauthenticated', next_step } itself and returns false.
function requireRuntimeBearer(req, res) {
  const bearer = String(req.headers && req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!S.equalToken(bearer, S.resolveRuntimeGoalToken(process.env))) {
    S._deps.sendJsonResponse(res, 401, { error: 'caller_unauthenticated', next_step: S.NEXT_STEPS.caller_unauthenticated });
    return false;
  }
  return true;
}

// The caller's OWN CTM session id from the `?lead_agent_session_id=` param, canonicalised exactly
// the way the wait branch canonicalises it (resolveParentCtmSessionId turns a provider thread id into
// the CTM id it belongs to). '' for an absent, malformed or unresolvable id: this read never throws
// and never refuses, so the WAIT branch below keeps its own refusals for a supplied id it cannot
// resolve, and a plain status read that names no caller simply has no ownership evidence.
//
// the same identity is the
// ownership evidence for the delivered-marker write below — the fact that a read of a terminal worker
// by its own lead IS a delivery, so every later channel (the worker-watch hook, the queued notice, the
// Stop nudge) skips it.
function callerLeadCtmSessionIdOf(rawLead) {
  const raw = String(rawLead == null ? '' : rawLead).trim();
  if (!raw || raw.length > 160 || /[\x00-\x1f\x7f]/.test(raw)) return '';
  try {
    // resolveDelegateLead returns today's resolver answer when it resolves, and the
    // ext: id itself for a well-formed external lead -- so a caller that names an external session
    // has the same identity here as it does on the create path.
    const resolveParent = S._deps.delegateWorker && S._deps.delegateWorker.resolveParentCtmSessionId;
    const parent = resolveDelegateLead({ getSession: S._deps.getSession, dbModule: S._deps.dbModule }, raw, resolveParent);
    return parent && parent.parent_ctm_session_id ? String(parent.parent_ctm_session_id) : '';
  } catch {
    /* expected: a thrown resolver row is unreadable caller evidence — no identity, so no marker and
       (in the wait branch) the refusal it already answers */
    return '';
  }
}

// × the shared delivered marker's read and write
// halves now live in lib/session-create/wait-payload.js — `watchDeliveredFor` (the hook's own
// channel, read BEFORE this read writes) and `recordReadDelivery` (the moved write). 01-functions
// stays at its file-size ceiling; the behaviour is unchanged apart from the read-before-write order.

// POST /api/sessions/delegate -- see lib/session-create/delegate-worker.js for the full contract.
// Route bodies/status codes exactly per.
async function handleDelegateSession(req, res) {
  if (!requireRuntimeBearer(req, res)) return undefined;
  try {
    const body = await S._deps.readJsonRequestBody(req, { limitBytes: 256 * 1024 });
    const programRefusal = S.programRouteReasonRefusal(body, S._deps);
    if (programRefusal) return S._deps.sendJsonResponse(res, 400, programRefusal);
    // A model/route that DIFFERS from the champion launches only with a verified basis
    // (the owner's own words, an active rule naming it, or an unservable champion). The program's own
    // route_reason_required rule above keeps its precedence, and a `null` answer is the
    // ordinary launch. The basis rides createWorkerSession into launch_json.routeDecision.
    const basis = await S.delegateOverrideBasis(body, S._deps);
    if (basis && basis.status) return S._deps.sendJsonResponse(res, basis.status, basis);
    const result = await S._deps.delegateWorker.createWorkerSession({
      briefPath: body.brief_path,
      cwd: body.cwd,
      route: body.route,
      model: body.model,
      agent: body.agent,
      harness: body.harness,
      workerProfile: body.worker_profile,
      parentAgentSessionId: body.parent_agent_session_id,
      // the lead's own tool-call id, injected by the Memda proxy from the MCP
      // request `_meta` -- persisted on delegationInvocations[0] by delegate-worker.js.
      callerToolUseId: body.caller_tool_use_id,
      // an ext: caller carries its own identity ('ext:<harness>:<id>'), a claim
      // about its process (`caller_lead`), and -- when neither identity source answered -- the
      // proxy's 'unidentified' marker. The create path verifies the evidence (requireEvidence) and
      // refuses any non-loopback socket; every field is undefined for a CTM-started lead, so the
      // CTM-started path is byte-identical.
      callerLead: body.caller_lead,
      externalLeadState: body.external_lead_state,
      remoteIsLoopback: isLoopbackRemote(req),
      requireEvidence: true,
      allowedTools: body.allowed_tools,
      maxTurns: body.max_turns,
      maxProviderRequests: body.max_provider_requests,
      maxOutputTokensTotal: body.max_output_tokens_total,
      deadlineMs: body.deadline_ms,
      noProgressTerminalTurns: body.no_progress_terminal_turns,
      title: body.title,
      mcpServers: body.mcp_servers,
      inheritUserSettings: body.inherit_user_settings,
      // a lead asks
      // for the owner's Chrome on the worker by passing `browser: true` and optionally the origins it
      // may act on. Both flow straight to createWorkerSession, which derives the worker's grant.
      browser: body.browser === true,
      browserOrigins: Array.isArray(body.browser_origins) ? body.browser_origins.slice(0, 16) : undefined,
      effort: body.effort,
      // the task card and the override reason/source; re-checked in createWorkerSession.
      task: body.task, routeReason: body.route_reason, routeSource: body.route_source,
      // the champion Memda forwarded, and the gate's basis — stored as
      // launch_json.routeDecision.champion / .basis / .basis_ref. Absent (an older Memda, or a
      // non-explicit call) both stay undefined and the stored record is byte-identical to today's.
      championRoute: body.champion_route, championModel: body.champion_model,
      routeBasis: basis && basis.basis ? { basis: basis.basis, basis_ref: basis.basis_ref === undefined ? null : basis.basis_ref } : null,
    });
    // 'hook' = the worker-watch hook wakes this lead, so it ends its turn
    // after delegating; anything unknown reads 'wait' (fail safe). The whole
    // decision, so the row and the response both name the branch that decided.
    const leadWake = leadWakeDecision(result && result.parent_ctm_session_id, S._deps, 'delegate');
    // a program EM caller that
    // delegates an IMPLEMENTATION worker is doing lane-sized work in its own session, so the 201
    // carries one soft notice. Never a refusal, never a status change, and the key is absent for
    // every other caller (a TL, a non-program lead, a review-profile worker) — the EM's rule is
    // "EM can be an implementer, but it is strongly suggested against", so this is a signal, not a gate.
    // the item is the worker cwd this request named -- realpath'd so two spellings of
    // one worktree count as one item; null (no cwd) keeps the sentence exactly.
    const emLaneWorkItem = typeof body.cwd === 'string' && body.cwd
      ? { key: await fsp.realpath(body.cwd).catch(() => body.cwd), cwd: body.cwd }
      : null;
    const emLaneWork = result && result.worker_profile !== 'review' && result.parent_ctm_session_id
      ? await emLaneWorkField(result.parent_ctm_session_id, 'delegation', S._deps, emLaneWorkItem)
      : null;
    return S._deps.sendJsonResponse(res, 201, {
      ...result,
      lead_wake: leadWake.mode,
      lead_wake_branch: leadWake.branch,
      lead_next_step: S.leadNextStep(leadWake.mode),
      ...(emLaneWork ? { em_lane_work: emLaneWork } : {}),
    });
  } catch (error) {
    const status = Number(error && error.status) || 400;
    return S._deps.sendJsonResponse(res, status, {
      error: (error && error.code) || 'delegate_failed',
      detail: error && error.message,
      // 'route_throttled' carries reason/retry_after_ms/until/recent_throttles/route
      // (DelegateError.extra, set by delegate-worker.js's admit check) -- every other
      // DelegateError leaves `extra` null, so this is a no-op for them.
      ...(error && error.extra ? error.extra : {}),
    });
  }
}

// GET /api/sessions/delegate/admission -- read-only snapshot of every route's admission
// state, { [alias]: { recent_throttles, throttled_until, quota_held, reason, refusals,
// last_refusal_at } } (delegate-worker.js's admit()/onWorkerEnd() feed the SAME in-memory
// module); memda_list_worker_routes (packages/agent/mcp-server.js) reads this to merge
// health:'throttled' onto the matching route.
async function handleDelegateAdmission(req, res) {
  return S._deps.sendJsonResponse(res, 200, S.workerAdmission.snapshot());
}

// The ONE public projection of a live lead's applied native launch constraint. Whitelisted
// keys only: {state:'known', agent, kind, model, effort}, or {state:'unknown'} /
// {state:'unknown', agent} -- no env, argv, token, route token, alias, source/origin, private path
// or any other session property can leave this function, and the agent comes from the session's own
// provider field through the shared normalizer (never from a model name).
//
// The two facts are deliberately SEPARATE. A resolved LIVE lead with a recognized agent always
// reports that agent, even when no pin applies -- the lead's own harness is what a native helper
// runs on, and it is known independently of any pick. The PIN stays 'unknown' then, and the caller
// must not read it as "no conflict" or as "the requested model was applied". An unresolved,
// non-live, unreadable or unrecognized lead reports NO agent at all.
//
// `kind:'routed'`'s model is the launch-time CONFIGURED TARGET snapshot: that launch's native role
// actually forces the reserved worker alias, and the live target it maps to may have moved since.
// It is evidence of what was configured at launch, never proof of the model a subagent consumed.
//
// A malformed or over-long pin value is never echoed: the agent is still reported, the pin stays
// unknown. PURE.
function _boundedLaunchToken(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return '';
  return /[\u0000-\u001f\u007f]/.test(trimmed) ? '' : trimmed;
}

function projectNativeSubagentLaunch(session) {
  const unknown = { state: 'unknown' };
  if (!session || typeof session !== 'object') return unknown;
  const agent = S.normalizeAgentType(session.agentType || session._providerId || session._resumeAgentType || '');
  // an OpenCode LEAD
  // is a live lead whose applied pick rides its inline OPENCODE_CONFIG_CONTENT, so its own harness
  // (and pin) must be reported exactly like a Claude/Codex lead's -- Memda keys the delegate ladder
  // on it (llm/delegate-lead-prefs.js). The projection itself is unchanged.
  if (agent !== 'codex' && agent !== 'claude' && agent !== 'opencode' && agent !== 'dsh') return unknown; // dsh: reported so Memda keys a dsh lead 'dsh' and refuses its native picks
  const pick = session.subagent_pick || (session.meta && session.meta.subagent_pick) || null;
  // the one additive key -- the recorded
  // fact that THIS launch refused native sub-agents (v58), on both the unknown and known shapes.
  const denied = !!pick && typeof pick === 'object' && !Array.isArray(pick) && pick.native_subagents === 'disabled'
    ? { native_subagents: 'disabled', ...dshLeadPair(agent, session) } : dshLeadPair(agent, session);
  const knownAgent = { state: 'unknown', agent, ...denied };
  if (!pick || typeof pick !== 'object' || Array.isArray(pick)) return knownAgent;
  if (!S.ACTIVE_SUBAGENT_LAUNCH_KINDS.has(pick.kind)) return knownAgent;
  const model = _boundedLaunchToken(pick.model, 200);
  if (pick.model && !model) return knownAgent;
  // null = unknown (a pre-v50 row, or a class that installs no role effort); '' = a KNOWN "no
  // role effort override"; a bounded token = the effort the launch actually wrote.
  const effort = typeof pick.effort === 'string' ? pick.effort : null;
  if (effort && !_boundedLaunchToken(effort, 32)) return knownAgent;
  return { state: 'known', agent, kind: pick.kind, model, effort: effort === null ? null : effort.trim(), ...denied };
}

function liveNativeSubagentLaunch(sessionId) {
  if (!sessionId) return { state: 'unknown' };
  try {
    return projectNativeSubagentLaunch(S._deps.getSession(sessionId));
  } catch {
    // expected: a session read that throws leaves no applied launch evidence at all -- the
    // caller hears 'unknown' (never a guessed constraint), exactly as an absent projection does.
    return { state: 'unknown' };
  }
}

// GET /api/sessions/delegate/parent?agent_session_id= -- model-picker (lead-and-delegate-
// Read-only: canonicalises a provider thread id or CTM
// session id to the lead's CTM session id with delegate-worker.js's own parent resolver, the
// one createWorkerSession applies, so Memda's delegate model preference is keyed by the
// same id the picker wrote it under. The same response adds native_subagent_launch -- the
// resolved LIVE session's APPLIED public pick, so Memda can refuse a native answer the running
// lead process would silently override. Every caller identity rule above is unchanged.
async function handleDelegateParent(req, res, url) {
  const agentSessionId = String((url && url.searchParams && url.searchParams.get('agent_session_id')) || '').trim();
  if (!agentSessionId || agentSessionId.length > 160 || /[\x00-\x1f\x7f]/.test(agentSessionId)) {
    return S._deps.sendJsonResponse(res, 400, { error: 'agent_session_id_invalid', detail: 'agent_session_id is required (at most 160 characters, no control characters)' });
  }
  // an ext: id resolves to itself with parent_resolution 'external' (200), so a
  // Memda delegate for an external lead never has to answer `delegate_parent_lookup_unavailable`.
  // resolveParentCtmSessionId itself is untouched, so its other readers never see an ext: id.
  const resolved = resolveDelegateLead({ getSession: S._deps.getSession, dbModule: S._deps.dbModule }, agentSessionId, S._deps.delegateWorker && S._deps.delegateWorker.resolveParentCtmSessionId) || {};
  return S._deps.sendJsonResponse(res, 200, {
    ...resolved,
    native_subagent_launch: liveNativeSubagentLaunch(resolved.parent_ctm_session_id),
  });
}

// the wait handlers' hook-armed early return. The harness read, the wake-mode decision and the
// per-worker `.armed` read all live in lib/session-create/lead-wake.js (the ONE definition of each);
// this module only composes them. `hookArmedForWorker` is required directly, the way worker-watch is
// below; `leadWakeMode` is read through its existing S.* binding (lib/api/sessions/init/01.js) -- a
// second top-level binding of the same name would redeclare it in the composed logical source.
// the DECISION wrappers the three response sites answer from, required the same
// way -- they have no S.* binding, and each one records its own `lead-wake-decided` row.
const {
  hookArmedForWorker, leadWakeDecision, callerLeadWakeDecision, waitWakeDecision,
} = require('../../../session-create/lead-wake');

// The one sentence the hook-armed answer carries. It NAMES the wake the
// watcher will deliver, so a lead that ends its turn here knows what it is waiting for.
const HOOK_ARMED_NEXT_STEP = 'End your turn now; the worker-watch hook wakes you once when this worker finishes, fails or asks a question.';

// is the worker-watch watcher armed for exactly this (lead, worker), on a lead this
// machine's watcher wakes by hook? Both halves are positive evidence: `leadWakeMode` proves a Claude
// lead whose machine has a watcher (marker files or the installed row), `hookArmedForWorker` proves
// this very worker's marker exists, so a wake is guaranteed rather than assumed. A callerless wait
// ('' lead) or an unknown/unarmed worker reads false and parks exactly as before.
function hookArmedWait({ leadCtmSessionId, workerId }) {
  try {
    if (!leadCtmSessionId) return false;
    return S.leadWakeMode(leadCtmSessionId, S._deps) === 'hook'
      && hookArmedForWorker(leadCtmSessionId, workerId, S._deps) === true;
  } catch {
    /* expected: an unreadable harness or marker is not evidence of an armed watcher -- the wait
       falls back to parking with the ordinary cap */
    return false;
  }
}

// the whole-set wait may only answer at once when NO live worker of the set is left
// unwatched -- the watcher wakes for a worker it holds `.armed`, so one unarmed live worker would
// otherwise be a fact the lead stops waiting for. A set with no live worker is not a hook-armed wait
// at all (there is nothing to be armed for), and neither is a lead the hook does not wake.
function hookArmedWholeSet(rows, leadCtmSessionId) {
  try {
    if (!leadCtmSessionId) return false;
    if (S.leadWakeMode(leadCtmSessionId, S._deps) !== 'hook') return false;
    const live = (Array.isArray(rows) ? rows : [])
      .filter((row) => row && row.ctm_session_id && !S.isTerminalWorkerRow(row));
    if (!live.length) return false;
    return live.every((row) => hookArmedForWorker(leadCtmSessionId, row.ctm_session_id, S._deps) === true);
  } catch {
    /* expected: an unreadable harness or marker set is not evidence of an armed watcher for every
       live worker -- the wait falls back to parking with the ordinary cap */
    return false;
  }
}

// `?watch=on|silent|off` on the two wait routes (default 'on'). Returns the
// validated mode, or null for anything else -- the caller answers 400 watch_invalid.
function parseWatchMode(url) {
  const raw = url && url.searchParams ? url.searchParams.get('watch') : null;
  if (raw === null) return 'on';
  const value = String(raw).trim();
  return S.WATCH_MODES.has(value) ? value : null;
}

// the wait routes' watcher wiring -- the production model call (lib/background-llm.js via
// worker-observability.js, never a provider client here), the SAME status reader the route
// already reads through, the worker's own transcript tail, and the worker row's own pin
// (route_alias + ':' + model; a row without one starts no watcher).
function waitWatchWiring() {
  const statusReader = S._deps.delegateWorker.getWorkerStatusWithProgress || S._deps.delegateWorker.getWorkerStatus;
  return {
    callModel: S.workerObservability.createWaitWatcherCallModel(),
    getStatus: (id) => statusReader.call(S._deps.delegateWorker, id),
    readTail: S.createWaitWatcherReadTail({ dbModule: S._deps.dbModule }),
    workerRoute: (id) => {
      const row = S._deps.dbModule && typeof S._deps.dbModule.getWorkerSession === 'function' ? S._deps.dbModule.getWorkerSession(id) : null;
      if (!row || !row.route_alias || !row.model) return null;
      return { route: String(row.route_alias), model: String(row.model) };
    },
  };
}

// ?wait_ms=N parks this request on the worker-change registry (no polling) and then
// answers with the ordinary status read plus woke_on / waited_ms.
// ?lead_agent_session_id=<id> makes the single-worker wait ALSO wake when a
// human submits input to the caller's lead session (resolveParentCtmSessionId canonicalises the
// provider thread id first). Caller door when the param is supplied but does NOT resolve,
// the wait is refused 400 wait_scope_unresolved (the same body as the whole-set wait) -- an
// unresolved caller has no scope to wait in. Without the param no human-input listener is
// registered at all (same as today).
// Caller door the WAIT (wait_ms present) requires the runtime bearer; a plain status
// read without wait_ms stays exactly as today (bearer-free, loopback auto-admin).
async function handleWorkerStatus(req, res, sessionId, url) {
  let wait = null;
  const watchMode = parseWatchMode(url);
  if (watchMode === null) return S._deps.sendJsonResponse(res, 400, { error: 'watch_invalid' });
  const rawWait = url && url.searchParams ? url.searchParams.get('wait_ms') : null;
  // The caller's own identity claim, read here but RESOLVED below (the wait branch, after its
  // bearer check, or the plain status return) — so neither path resolves it before it is authorised.
  const rawLead = url && url.searchParams ? String(url.searchParams.get('lead_agent_session_id') || '').trim() : '';
  if (rawWait !== null) {
    if (!requireRuntimeBearer(req, res)) return undefined;
    if (!/^\d+$/.test(rawWait)) return S._deps.sendJsonResponse(res, 400, { error: 'wait_ms_invalid' });
    // `waitMs` is the clamp, `requestedMs` what the caller asked for, so a
    // Codex segment shorter than the request hands the rest of the caller's own budget back.
    wait = { waitMs: Math.min(WORKER_WAIT_MAX_MS, Math.max(WORKER_WAIT_MIN_MS, Number(rawWait))), requestedMs: Math.max(WORKER_WAIT_MIN_MS, Number(rawWait)), wokeOn: 'timeout', waitedMs: 0 };
    // The waiter and the close listener exist BEFORE the first (slow: proxy budget +
    // git capture) read, so a terminal or generation event published while that read is
    // pending has already resolved the handle instead of waking nobody. The generation is
    // the live session's (no DB); unknown until the first read lands, it is filled in then.
    const startedAt = Date.now();
    let liveGeneration;
    try { liveGeneration = S._deps.getSession(sessionId)?._workerGeneration; } catch { liveGeneration = undefined; /* expected: the first read below supplies it */ }
    let leadCtmSessionId = '';
    if (rawLead && rawLead.length <= 160 && !/[\x00-\x1f\x7f]/.test(rawLead)) {
      // the ONE caller-identity resolution (callerLeadCtmSessionIdOf) — the same id is
      // the wait's scope here and the delivered-marker owner below.
      leadCtmSessionId = callerLeadCtmSessionIdOf(rawLead);
      // Caller door a supplied lead that does not resolve leaves no scope to wait in --
      // the same 400 wait_scope_unresolved the whole-set wait answers, never "as today".
      if (!leadCtmSessionId) return S._deps.sendJsonResponse(res, 400, { error: 'wait_scope_unresolved' });
      // an ext: lead is local-only. A caller that names an external session from a
      // non-loopback socket has no standing to wait here, even with a valid bearer (the bearer gate
      // above already ran). Same 403 code as the create path, reason `external_not_local`.
      if (parseExternalLeadId(leadCtmSessionId) && !isLoopbackRemote(req)) {
        return S._deps.sendJsonResponse(res, 403, { error: 'caller_unresolved', reason: 'external_not_local', next_step: S.NEXT_STEPS.caller_unresolved });
      }
      // The wait is OWNED too. A lead that resolves but is
      // not the worker row's recorded parent has no standing to wait on this worker --
      // 403 worker_not_owned, the same body the resume path answers. Read through the
      // row's own reader; a row that cannot be read leaves no ownership to prove, and the
      // wait proceeds to the ordinary status path (which reports worker_not_found itself),
      // so an unreadable row can never fabricate a refusal OR an allow here.
      let waitOwnerRow = null;
      try { waitOwnerRow = S._deps.dbModule && typeof S._deps.dbModule.getWorkerSession === 'function' ? S._deps.dbModule.getWorkerSession(sessionId) : null; }
      catch { waitOwnerRow = null; /* expected: an unreadable row leaves no ownership to prove either way -- the status read below owns that failure */ }
      if (waitOwnerRow && String(waitOwnerRow.parent_ctm_session_id || '') !== leadCtmSessionId) {
        return S._deps.sendJsonResponse(res, 403, { error: 'worker_not_owned', next_step: S.NEXT_STEPS.worker_not_owned });
      }
    }
    // the caller's harness is only known once the lead resolved above, so the Codex
    // cap is applied here rather than at the clamp -- a Codex lead never parks past Codex's 300 s
    // MCP call ceiling. No lead param (or an unreadable one) means no cap.
    wait.waitMs = S.capWaitMs(wait.waitMs, leadCtmSessionId);
    wait.leadCtmSessionId = leadCtmSessionId; // the response's carry-over needs the caller.
    // a Claude lead
    // in hook mode whose worker is ALREADY armed is not parked at all -- the worker-watch watcher
    // wrote `.armed` for exactly this (lead, worker), so it wakes the lead once and this call
    // answers at once instead of being moved to the background by Claude Code at 120 s.
    wait.hookArmed = hookArmedWait({ leadCtmSessionId, workerId: sessionId });
    const handle = S.workerObservability.waitForWorkers({
      workerIds: [sessionId], leadId: leadCtmSessionId || null, waitMs: wait.waitMs,
      generationById: { [sessionId]: liveGeneration },
      ...(watchMode === 'off' ? {} : { watchMode, ...waitWatchWiring() }),
    });
    wait.decisions = [];
    let gone = false;
    res.on('close', () => { if (!res.writableEnded) { gone = true; handle.release(); } });
    try {
      const statusReader = S._deps.delegateWorker.getWorkerStatusWithProgress || S._deps.delegateWorker.getWorkerStatus;
      const first = await statusReader.call(S._deps.delegateWorker, sessionId);
      if (gone) return undefined;
      // a report written while the process
      // is still alive is not terminal -- park and let the real exit wake us.
      // This branch is deliberately NOT dedup-gated. A lead that NAMES a
      // worker wants that worker's state now -- the worker-watch hook's own delivery must not turn a
      // name into a park. The fact the hook already handed this lead is still not sent twice: the
      // read below passes the shared `.delivered` marker into `applyTerminalReportDedup`, which
      // withholds the text and names the path + digest instead.
      if (first && S.workerObservability.isFinalWorkerStatus(first)) {
        handle.release();
        wait.wokeOn = 'terminal';
      } else if (wait.hookArmed) {
        // the watcher holds this worker armed and it is not terminal, so the lead is
        // told to end its turn instead of parking -- one wake, delivered by the watcher.
        handle.release();
        wait.wokeOn = 'hook_armed';
        wait.waitedMs = Date.now() - startedAt;
      } else {
        if (first && first.generation != null) handle.setGeneration(sessionId, first.generation);
        const wake = await handle.promise;
        wait.wokeOn = wake.why;
        wait.watcherReason = wake.detail && typeof wake.detail.reason === 'string' ? wake.detail.reason : null;
        wait.decisions = wake.decisions || [];
        wait.waitedMs = Date.now() - startedAt;
        if (gone) return undefined;
      }
    } catch (error) {
      handle.release();
      return S._deps.sendJsonResponse(res, Number(error && error.status) || 400, { error: (error && error.code) || 'worker_status_failed' });
    }
  }
  // the caller identity the marker write below needs. A wait already resolved it
  // (post-bearer); a plain status read resolves its own claim HERE, best-effort and post-auth — an
  // absent param resolves to '' without touching the deps, and an unresolvable one only means no
  // marker (the read itself is unchanged).
  const callerLeadCtmSessionId = wait ? wait.leadCtmSessionId : callerLeadCtmSessionIdOf(rawLead);
  return handleWorkerStatusRead(req, res, sessionId, url, wait, callerLeadCtmSessionId);
}

// the single-id HTTP read and the whole-set wait's `worker` payload go through
// the ONE reader path (workerStatusReadPayload, ./03-functions.js) -- same stamping, same include_report
// rules; this wrapper only maps a reader throw to the historical HTTP error shape.
// `callerLeadCtmSessionId` is the OWNING lead, already proven by the caller (empty
// for a callerless read), and it is what makes a terminal read a delivery.
async function handleWorkerStatusRead(req, res, sessionId, url, wait, callerLeadCtmSessionId = '') {
  try {
    const result = await functions3.workerStatusReadPayload(sessionId, url, callerLeadCtmSessionId);
    if (wait && result) {
      result.woke_on = wait.wokeOn;
      result.waited_ms = wait.waitedMs;
      // the watcher's own outcome rides beside woke_on -- why it woke the lead and
      // every decision it recorded (empty when no tick ran or no watcher started).
      result.watcher_reason = wait.watcherReason || null;
      result.watcher_decisions = wait.decisions || [];
      // a non-terminal wake names
      // the worker that is still live and tells the lead to re-issue the wait -- this wait
      // covered exactly one worker, so its own status is the whole answer. A terminal wake
      // leaves nothing to wait on: null.
      // a provisional report_ready is
      // non-final, so the lead is told to keep waiting -- and the status words say why.
      // a lead whose machine has the worker-watch hook is woken by it, so a wake that
      // carried no fact tells it to END ITS TURN instead of parking again.
      const wakeMode = waitWakeDecision(wait.leadCtmSessionId, wait.wokeOn, S._deps);
      // the same branch the whole-set wait reports, one key on the status-wait.
      result.lead_wake_branch = wakeMode.branch;
      // a hook-armed answer never parked -- it names the watcher's single wake
      // instead of a re-wait instruction.
      result.lead_next_step = wait.wokeOn === 'hook_armed'
        ? HOOK_ARMED_NEXT_STEP
        : (typeof result.status === 'string' && !S.workerObservability.isFinalWorkerStatus(result))
          ? S.waitNextStep({ workerId: sessionId, status: functions3.waitStatusLabel(result), leadWake: wakeMode.mode })
          : null;
      // a Codex call is capped at 280 s, so a longer request comes back with the
      // rest of ITS OWN budget named; the lead re-issues the wait rather than losing the remainder.
      const carry = S.codexWaitCarryOver({ leadCtmSessionId: wait.leadCtmSessionId, requestedMs: wait.requestedMs, segmentMs: wait.waitMs, waitedMs: wait.waitedMs, wokeOn: wait.wokeOn, deps: S._deps });
      if (carry) { result.remaining_ms = carry.remaining_ms; result.lead_next_step = carry.lead_next_step; }
    }
    // a non-terminal wake answers slim; a terminal one keeps today's payload.
    return S._deps.sendJsonResponse(res, 200, wait && !S.workerObservability.isFinalWorkerStatus(result)
      ? waitPayload.slimNonTerminalPayload(result, { url, workerId: sessionId }) : result);
  } catch (error) {
    const status = Number(error && error.status) || 400;
    return S._deps.sendJsonResponse(res, status, { error: (error && error.code) || 'worker_status_failed' });
  }
}

// (lead-aware wait): GET /api/sessions/workers/wait?lead_agent_session_id=<id>&wait_ms=N
// -- the whole-set wait. One request parks on EVERY live worker of the calling lead at once
// (listWorkerSessionsByParent) plus that lead's humanSubmit, so a lead with several
// workers no longer has to wait on them one at a time, and it wakes when its own user types.
//
// Response: { woke_on, waited_ms, worker, workers[] } where `worker` is the woken worker's
// FULL status payload -- read through the SAME status reader + stamping path the single-id
// route uses (workerStatusReadPayload, ./03-functions.js: markAgentConsumed / markAcknowledged /
// markConsumed and the include_report rules), so a delivered terminal worker is consumed
// and the next whole-set wait does not repeat it.
async function handleWorkersWait(req, res, url) {
  // Caller door the whole-set wait requires the runtime bearer even on loopback.
  if (!requireRuntimeBearer(req, res)) return undefined;
  const watchMode = parseWatchMode(url);
  if (watchMode === null) return S._deps.sendJsonResponse(res, 400, { error: 'watch_invalid' });
  const rawLead = url && url.searchParams ? String(url.searchParams.get('lead_agent_session_id') || '').trim() : '';
  if (!rawLead) return S._deps.sendJsonResponse(res, 400, { error: 'wait_scope_unresolved' });
  if (rawLead.length > 160 || /[\x00-\x1f\x7f]/.test(rawLead)) {
    return S._deps.sendJsonResponse(res, 400, { error: 'lead_agent_session_id_invalid' });
  }
  // the same resolver the single-worker wait uses -- today's CTM resolution, then an
  // ext: id. A resolved external lead is local-only, exactly as on the single-worker wait.
  const parent = resolveDelegateLead({ getSession: S._deps.getSession, dbModule: S._deps.dbModule }, rawLead, S._deps.delegateWorker && S._deps.delegateWorker.resolveParentCtmSessionId);
  const leadCtmSessionId = parent && parent.parent_ctm_session_id ? parent.parent_ctm_session_id : '';
  if (!leadCtmSessionId) return S._deps.sendJsonResponse(res, 400, { error: 'wait_scope_unresolved' });
  if (parseExternalLeadId(leadCtmSessionId) && !isLoopbackRemote(req)) {
    return S._deps.sendJsonResponse(res, 403, { error: 'caller_unresolved', reason: 'external_not_local', next_step: S.NEXT_STEPS.caller_unresolved });
  }
  const rawWait = url && url.searchParams ? url.searchParams.get('wait_ms') : null;
  if (rawWait !== null && !/^\d+$/.test(rawWait)) return S._deps.sendJsonResponse(res, 400, { error: 'wait_ms_invalid' });
  // a Codex lead's wait is held under Codex's 300 s MCP call ceiling right after the
  // ordinary clamp; the route-scoped `?route=` wait below shares the same capped value.
  // `requestedMs` keeps what the caller ASKED for, so a Codex segment shorter
  // than the request can hand the rest of the caller's own budget back as `remaining_ms`.
  const requestedMs = Math.max(WORKER_WAIT_MIN_MS, rawWait !== null ? Number(rawWait) : 240000);
  const waitMs = S.capWaitMs(Math.min(WORKER_WAIT_MAX_MS, requestedMs), leadCtmSessionId);
  // an optional `route` parks on the alias's hold instead of the lead's workers.
  const rawRoute = url && url.searchParams ? url.searchParams.get('route') : null;
  if (rawRoute !== null) {
    if (rawRoute.length < 1 || rawRoute.length > 120 || !/^[A-Za-z0-9._-]+$/.test(rawRoute)) {
      return S._deps.sendJsonResponse(res, 400, { error: 'route_invalid' });
    }
    const routeStartedAt = Date.now();
    const routeHandle = S.workerObservability.waitForRouteClear({ alias: rawRoute, leadId: leadCtmSessionId, waitMs });
    let routeGone = false;
    res.on('close', () => { if (!res.writableEnded) { routeGone = true; routeHandle.release(); } });
    let routeWake;
    try { routeWake = await routeHandle.promise; } finally { routeHandle.release(); }
    if (routeGone) return undefined;
    return S._deps.sendJsonResponse(res, 200, {
      woke_on: routeWake.why,
      waited_ms: Date.now() - routeStartedAt,
      route: rawRoute,
      admission: S.workerAdmission.snapshot()[rawRoute] || null,
      // a route hold covers no worker of this lead -- nothing is live to wait on.
      lead_next_step: null,
    });
  }
  let rows = [];
  try { rows = S._deps.dbModule.listWorkerSessionsByParent(leadCtmSessionId); } catch { rows = []; /* expected: an unreadable set fails open to an empty wait (user_input/timeout still serve) */ }
  const workersSummary = () => rows.map((row) => ({
    ctm_session_id: row.ctm_session_id,
    status: row.terminal_status || (row.terminal_at ? 'exited' : 'working'),
    generation: Number.isInteger(row.generation) && row.generation > 0 ? row.generation : 1,
    terminal: S.isTerminalWorkerRow(row),
  })).filter(Boolean);
  // the reap-once switch, read once per request so every gate in
  // this handler agrees. OFF (`CTM_WORKER_WAIT_REAP_ONCE=0`) restores the predicate below.
  const reapOnce = functions3.reapOnceEnabled();
  // Pending mail first: a terminal worker never consumed and never acknowledged answers at
  // once (earliest terminal_at), exactly like the single-id route's already-terminal check.
  // "pending" is the DELIVERY fact, not the retention stamp -- a
  // report handed over on a parked path is mail this lead already has, even with consumed_at empty.
  // a generation whose provisional hand-over already carried THIS text is
  // delivered mail too, so the row's report file is read once (same read, same cap as the status
  // read) for the rows whose stamp covers the current generation. OFF keeps today's predicate.
  const stampedShaById = reapOnce ? await functions3._currentReportShas(rows) : null;
  const pendingTerminal = rows
    .filter((row) => (reapOnce
      ? functions3._terminalUndelivered(row, null, stampedShaById[row.ctm_session_id], leadCtmSessionId)
      : (S.isTerminalWorkerRow(row) && !row.consumed_at && !row.acknowledged_at)))
    .sort((a, b) => String(a.terminal_at || '').localeCompare(String(b.terminal_at || '')))[0];
  const startedAt = Date.now();
  let wokeOn = 'timeout';
  let wokeWorkerId = null;
  let watcherReason = null;
  let watcherDecisions = [];
  // the whole-set wait answers at once only when EVERY live worker of the set is armed
  // (nothing in the set is left unwatched) on a lead the hook wakes. A set with a pending terminal
  // already answers at once through `pendingTerminal` below, so it is not this path's business.
  const hookArmed = !pendingTerminal && hookArmedWholeSet(rows, leadCtmSessionId);
  if (pendingTerminal) {
    wokeOn = 'terminal';
    wokeWorkerId = pendingTerminal.ctm_session_id;
  } else {
    // The waiter and the close listener are registered BEFORE the first read.
    const generationById = {};
    for (const row of rows) generationById[row.ctm_session_id] = S._deps.getSession(row.ctm_session_id)?._workerGeneration;
    const handle = S.workerObservability.waitForWorkers({
      rows, leadId: leadCtmSessionId, waitMs, generationById,
      ...(watchMode === 'off' ? {} : { watchMode, ...waitWatchWiring() }),
    });
    let gone = false;
    res.on('close', () => { if (!res.writableEnded) { gone = true; handle.release(); } });
    try {
      const statusReader = S._deps.delegateWorker.getWorkerStatusWithProgress || S._deps.delegateWorker.getWorkerStatus;
      for (const row of rows) {
        // Narrow each waiter's generation to the first read's live value, one read per
        // worker, stop early if the waiter already woke or the client is gone. A terminal row
        // that was already consumed/acknowledged is DELIVERED mail, not pending: it must not
        // answer the wait again, so the terminal check honors the row's stamps.
        if (wokeWorkerId || gone) break;
        try {
          const first = await statusReader.call(S._deps.delegateWorker, row.ctm_session_id);
          if (first && first.generation != null) handle.setGeneration(row.ctm_session_id, first.generation);
          // provisional is not terminal here
          // either -- a live worker's report is not mail.
          // The same delivery predicate as `pendingTerminal`
          // above, with `first` (this instant's read) as the terminality evidence so a worker that
          // terminalized since the row read still answers.
          if (first && S.workerObservability.isFinalWorkerStatus(first)
            && (reapOnce ? functions3._terminalUndelivered(row, first, stampedShaById[row.ctm_session_id], leadCtmSessionId) : (!row.consumed_at && !row.acknowledged_at))) {
            handle.release(); wokeOn = 'terminal'; wokeWorkerId = row.ctm_session_id; break;
          }
        } catch { /* expected: one unreadable worker never fails the whole-set wait */ }
      }
      if (!wokeWorkerId && !gone) {
        if (hookArmed) {
          // every live worker of the set is armed, so the watcher wakes the lead for
          // whichever of them finishes; this call answers at once instead of parking.
          wokeOn = 'hook_armed';
        } else {
          const wake = await handle.promise;
          wokeOn = wake.why;
          wokeWorkerId = wake.workerId;
          // the watcher's own outcome (why it woke the lead, and every decision it
          // recorded) rides beside woke_on.
          watcherReason = wake.detail && typeof wake.detail.reason === 'string' ? wake.detail.reason : null;
          watcherDecisions = wake.decisions || [];
        }
      }
    } finally {
      handle.release();
    }
    if (gone) return undefined;
  }
  const waitedMs = Date.now() - startedAt;
  // live finding: `rows` was read BEFORE the wait parked, so a worker that went
  // terminal DURING the wait (the wake itself) still reported `working`. Re-read the
  // set before summarizing so the answer carries the post-wake truth.
  try { rows = S._deps.dbModule.listWorkerSessionsByParent(leadCtmSessionId); } catch { /* expected: an unreadable re-read keeps the pre-wait rows */ }
  const summary = workersSummary();
  let workerPayload = null;
  if (wokeWorkerId) {
    // Reuse the single-id read path exactly: it stamps consumed_at/acknowledged_at and
    // honors include_report, so a delivered terminal worker is not returned twice.
    // getWorkerStatus's payload carries no ctm_session_id of its own; the whole-set answer
    // names the woken worker, so stamp it here rather than widening the status reader. A
    // reader throw names the worker with the error instead of failing the whole answer.
    try {
      // the woken worker's payload is read for THIS lead (`leadCtmSessionId` is the
      // wait's own resolved caller), so the same read records the delivery.
      workerPayload = await functions3.workerStatusReadPayload(wokeWorkerId, url, leadCtmSessionId);
      if (workerPayload && typeof workerPayload === 'object' && !workerPayload.error) workerPayload.ctm_session_id = wokeWorkerId;
    } catch (error) {
      workerPayload = { error: (error && error.code) || 'worker_status_failed', status: 'failed', ctm_session_id: wokeWorkerId };
    }
  }
  // the wake DECISION for a no-fact wake (it also
  // records the branch), and the Codex carry-over when this segment was capped short of the request.
  const leadWake = waitWakeDecision(leadCtmSessionId, wokeOn, S._deps);
  const carry = S.codexWaitCarryOver({ leadCtmSessionId, requestedMs, segmentMs: waitMs, waitedMs, wokeOn, deps: S._deps });
  const body = {
    woke_on: wokeOn,
    waited_ms: waitedMs,
    watcher_reason: watcherReason,
    watcher_decisions: watcherDecisions,
    worker: workerPayload,
    workers: summary,
    // which branch decided the wake mode this answer reports.
    lead_wake_branch: leadWake.branch,
    // non-null while some worker this wait covered is still live. The
    // woken worker is named first (a wake on an advisory/generation/user_input/`watcher`
    // leaves it working); a terminal wake names the first still-live row of the summary
    // instead, so a lead with several workers is never told to stop waiting while one runs.
    // a hook-armed answer carries the one sentence that names the watcher's
    // wake -- it is not a "keep waiting" instruction at all, so it replaces waitLeadNextStep.
    lead_next_step: carry ? carry.lead_next_step
      : (wokeOn === 'hook_armed' ? HOOK_ARMED_NEXT_STEP : functions3.waitLeadNextStep({ wokeWorkerId, workerPayload, summary, leadWake: leadWake.mode })),
    ...(carry ? { remaining_ms: carry.remaining_ms } : {}),
  };
  // a non-terminal wake answers slim (?verbose=1 keeps today's payload).
  return S._deps.sendJsonResponse(res, 200, wokeOn === 'terminal'
    ? body : waitPayload.slimNonTerminalPayload(body, { url }));
}


// Verbatim move of the legacy POST /api/sessions/:id/submit-prompt inline body.
async function handleSubmitPrompt(req, res, sessionId, url) {
  const originalSocket = req?.socket || null;
  const requestDisconnected = () => {
    const socketCurrent = originalSocket
      ? req?.socket === originalSocket && originalSocket.destroyed !== true
      : req?.socket == null;
    return req?.aborted === true
      || (req?.destroyed === true && req?.complete !== true)
      || !socketCurrent
      || res?.destroyed === true || res?.writableEnded === true;
  };
  try {
    const scopeHandle = S._deps.captureRootPromptHttpScope?.(req, url, res) || null;
    const body = await S._deps.readJsonRequestBody(req, { limitBytes: 12 * 1024 * 1024 });
    const currentWorker = S._deps.getSession(sessionId);
    let workerRow = null;
    try { workerRow = S._deps.dbModule && S._deps.dbModule.getWorkerSession ? S._deps.dbModule.getWorkerSession(sessionId) : null; }
    catch { workerRow = null; /* expected: a DB read failure is not proof the worker is terminal */ }
    if ((currentWorker && currentWorker.agentRole === 'worker') || workerRow) {
      if ((currentWorker && workerProcessExited(currentWorker))
          || (workerRow && (workerRow.terminal_at || workerRow.terminal_status))) {
      return S._deps.sendJsonResponse(res, 409, {
        ok: false, status: 'blocked', code: 'worker_terminal',
        message: 'This worker process has exited; use worker-resume to continue it.',
      });
      }
      return S._deps.sendJsonResponse(res, 409, {
        ok: false, status: 'blocked', code: 'worker_busy',
        message: 'Delegated workers accept corrections through worker-resume.',
      });
    }
    const result = await S._deps.submitRootPromptHttp(req, url, sessionId, {
        text: body.text,
        clientMessageId: body.clientMessageId,
        attachments: body.attachments,
        source: body.source || 'http',
        response: res,
        scopeHandle,
      });
    if (requestDisconnected()) return;
    const statusCode = result.ok
      ? 202
      : result.code === 'prompt_too_large'
        ? 413
        : [400, 401, 403, 409, 503].includes(Number(result.httpStatus || result.statusCode || result.status))
          ? Number(result.httpStatus || result.statusCode || result.status)
          : (['client_message_id_required', 'message_required', 'invalid_client_message_id'].includes(result.code)
            ? 400
            : result.code === 'remote_command_auth_unavailable' || result.code === 'root_prompt_unavailable'
              ? 503 : 409);
    return S._deps.sendJsonResponse(res, statusCode, result);
  } catch (error) {
    if (requestDisconnected()) return;
    return S._deps.sendJsonResponse(res, error?.statusCode || 400, {
      ok: false,
      status: 'failed',
      code: 'invalid_request',
      message: error?.message || 'Invalid request.',
    });
  }
}

async function handleWorkerResume(req, res, sessionId) {
  // Caller door worker-resume requires the runtime bearer even on loopback.
  if (!requireRuntimeBearer(req, res)) return undefined;
  try {
    const body = await S._deps.readJsonRequestBody(req, { limitBytes: 128 * 1024 });
    const result = await S._deps.delegateWorker.resumeWorkerSession(sessionId, {
      message: body.text,
      clientMessageId: body.clientMessageId,
      workerProfile: body.worker_profile,
      // The caller identity of a resume, so a delegated
      // worker is refused nesting and an ABSENT caller is refused outright (403 caller_unresolved) -- no more fail-open.
      parentAgentSessionId: body.parent_agent_session_id,
      // an ext: caller on resume carries its own identity plus the process claim
      // the create path already verifies (requireEvidence: true inside the continuation) and the
      // loopback flag the external branch needs. Every field is undefined for a CTM-started lead, so
      // the CTM-started resume path is byte-identical.
      callerLead: body.caller_lead,
      externalLeadState: body.external_lead_state,
      remoteIsLoopback: isLoopbackRemote(req),
      // the same proxy-injected call id, persisted on the continuation receipt (worker-continuation.js validCallerToolUseId).
      callerToolUseId: body.caller_tool_use_id,
      // the user's explicit extra leases (only on their yes, per the skill).
      extraLeases: body.extra_leases,
      ...(body.task === undefined ? {} : { task: body.task }), // optional task card, re-checked against the stored profile (runtime_json.resumeTask).
      ownedPaths: Array.isArray(body.owned_paths) ? body.owned_paths : undefined, // the replacement owned-file list; undefined keeps the stored one.
    });
    // worker_nesting_refused carries its own http_status (403) -- the continuation's
    // other blocked results stay on the existing 400/409/503 mapping. Extra_leases_invalid
    // carries 400; task_lease_ceiling carries 409 with next_step/lease/task_requests/base_requests.
    const status = result.accepted === true ? 202 : (result.code === 'message_required' || result.code === 'client_message_id_required' || result.code === 'extra_leases_invalid' ? 400 : (Number.isInteger(result.http_status) ? result.http_status : (result.code === 'route_throttled' ? 503 : 409)));
    // the same wake-mode contract as the delegate route, resolved from the caller.
    // the decision, so the row and the response both name the branch.
    const leadWake = callerLeadWakeDecision(body.parent_agent_session_id, S._deps);
    return S._deps.sendJsonResponse(res, status, { ...result, lead_wake: leadWake.mode, lead_wake_branch: leadWake.branch, lead_next_step: S.leadNextStep(leadWake.mode) });
  } catch (error) {
    return S._deps.sendJsonResponse(res, Number(error && error.status) || 400, {
      accepted: false, code: error && error.code || 'worker_resume_failed', status: 'blocked', message: error && error.message || 'Worker continuation failed.',
    });
  }
}

// the lead stops a worker it owns. Runtime bearer, like resume.
async function handleWorkerStop(req, res, sessionId) {
  if (!requireRuntimeBearer(req, res)) return undefined;
  try {
    const body = await S._deps.readJsonRequestBody(req, { limitBytes: 128 * 1024 });
    const result = await S._deps.delegateWorker.stopWorkerSession(sessionId, {
      mode: body.mode, reason: body.reason, graceMs: body.grace_ms, parentAgentSessionId: body.parent_agent_session_id,
      // a stop carries no evidence -- only the id and the loopback flag, so a
      // non-loopback ext: caller is refused `external_not_local` and a loopback one is refused
      // `worker_not_owned` unless it is the recorded parent.
      remoteIsLoopback: isLoopbackRemote(req),
    });
    const status = result.accepted === true ? 202 : (Number.isInteger(result.http_status) ? result.http_status : 409);
    return S._deps.sendJsonResponse(res, status, result);
  } catch (error) {
    return S._deps.sendJsonResponse(res, Number(error && error.status) || 400, {
      accepted: false, code: error && error.code || 'worker_stop_failed', message: error && error.message || 'Worker stop failed.',
    });
  }
}

// Lead-model switch. The
// state machine lives in lib/lead-model-switch.js; these three handlers only translate it to HTTP.
// Auth: POST is admin + step-up like WS 'model-change'; GET is read (lib/auth-rules.js).
function sendLeadModelResult(res, result) {
  if (result.ok) return S._deps.sendJsonResponse(res, 200, { ok: true, request: result.request });
  const { status, ...body } = result;
  return S._deps.sendJsonResponse(res, status || 400, { ...body, ok: false });
}

async function handleLeadModelSwitch(req, res, sessionId) {
  // the public body is bounded at 4 KiB and the ORIGINAL parsed value is forwarded to the
  // strict normalizer. An array, null or primitive is NOT silently rewritten to `{}` here -- the
  // controller refuses it as a malformed body.
  let body;
  try { body = await S._deps.readJsonRequestBody(req, { limitBytes: 4 * 1024 }); }
  catch (error) { return S._deps.sendJsonResponse(res, error && error.message === 'request_body_too_large' ? 413 : 400, { ok: false, code: 'invalid_request', message: error && error.message || 'Invalid request.' }); }
  return sendLeadModelResult(res, await S._deps.leadModelSwitch.request(sessionId, body));
}

// Rows for the picker's Lead tab: only what this session's CLI can switch to (lib/lead-model-options.js).
async function handleLeadModelOptions(res, sessionId) {
  try {
    const { status, body } = await S._deps.leadModelSwitch.options(sessionId);
    return S._deps.sendJsonResponse(res, status, body);
  } catch (error) {
    return S._deps.sendJsonResponse(res, 500, { ok: false, code: 'lead_model_options_failed', message: String(error && error.message || error).slice(0, 200) });
  }
}

function handleLeadModelRequestRead(res, sessionId) {
  return S._deps.sendJsonResponse(res, 200, { request: S._deps.leadModelSwitch.get(sessionId) });
}

function handleLeadModelRequestCancel(res, sessionId) {
  return sendLeadModelResult(res, S._deps.leadModelSwitch.cancel(sessionId));
}

// the four lead-model calls of
// a MIRROR session are answered BY THE BOX that owns it (the hub holds no session for the id, so
// the handlers below can only 404). A local id is untouched: the mirror lookup misses and the
// handler runs byte-identically. Same shape as the lifecycle forward at the park/wake route.
async function leadModelRoute(req, res, params, kind) {
  let sessionId = '';
  try { sessionId = decodeURIComponent(params['1'] || ''); }
  catch { return S._deps.sendJsonResponse(res, 400, { ok: false, error: 'invalid_session_id' }); }
  if (await S.remoteMachineCatalog.forwardLeadModelRequest(req, res, sessionId, kind)) return undefined;
  if (kind === 'switch') return handleLeadModelSwitch(req, res, sessionId);
  if (kind === 'options') return handleLeadModelOptions(res, sessionId);
  if (kind === 'request') return handleLeadModelRequestRead(res, sessionId);
  return handleLeadModelRequestCancel(res, sessionId);
}
exports.configure = configure;
exports.handleSessionsIntegrity = handleSessionsIntegrity;
exports.handleSessionsIntegrityFix = handleSessionsIntegrityFix;
exports.handleSessionsRelinkAudit = handleSessionsRelinkAudit;
exports.handleSessionsRepoint = handleSessionsRepoint;
exports.handleSessionInterrupt = handleSessionInterrupt;
exports.handleSessionWorkflow = handleSessionWorkflow;
exports.requireRuntimeBearer = requireRuntimeBearer;
exports.handleDelegateSession = handleDelegateSession;
exports.handleDelegateAdmission = handleDelegateAdmission;
exports._boundedLaunchToken = _boundedLaunchToken;
exports.projectNativeSubagentLaunch = projectNativeSubagentLaunch;
exports.liveNativeSubagentLaunch = liveNativeSubagentLaunch;
exports.handleDelegateParent = handleDelegateParent;
exports.parseWatchMode = parseWatchMode;
exports.waitWatchWiring = waitWatchWiring;
exports.handleWorkerStatus = handleWorkerStatus;
exports.handleWorkerStatusRead = handleWorkerStatusRead;
exports.handleWorkersWait = handleWorkersWait;
exports.waitLeadNextStep = functions3.waitLeadNextStep;
exports.waitStatusLabel = functions3.waitStatusLabel;
exports.workerStatusReadPayload = functions3.workerStatusReadPayload;
exports.handleSubmitPrompt = handleSubmitPrompt;
exports.handleWorkerResume = handleWorkerResume;
exports.handleWorkerStop = handleWorkerStop;
exports.sendLeadModelResult = sendLeadModelResult;
exports.handleLeadModelSwitch = handleLeadModelSwitch;
exports.handleLeadModelOptions = handleLeadModelOptions;
exports.handleLeadModelRequestRead = handleLeadModelRequestRead;
exports.handleLeadModelRequestCancel = handleLeadModelRequestCancel;
exports.leadModelRoute = leadModelRoute;
