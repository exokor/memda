'use strict';
const S = require('../state');
const functions1 = require('./01-functions');



async function handleDelegateProbe(req, res) {
  try {
    const body = await S._deps.readJsonRequestBody(req, { limitBytes: 16 * 1024 });
    const result = await S._deps.delegateWorker.probeWorkerRoute({ route: body.route, model: body.model });
    return S._deps.sendJsonResponse(res, result.generation_succeeded === true ? 200 : (result.code === 'route_model_required' ? 400 : 200), result);
  } catch (error) {
    return S._deps.sendJsonResponse(res, Number(error && error.status) || 400, {
      generation_succeeded: false, code: error && error.code || 'generation_probe_failed', message: error && error.message || 'Generation probe failed.',
    });
  }
}

// POST /api/sessions/:id/native-subagents/clear: hide non-running native items so they
// drop from the next frame. Two forms:
//   {}              -> the group cutoff: hide every non-running row with lastActivityMs <= now.
//   { keys: [...] } -> hide those rows by key (any status, incl. a running row).
// A cutoff cannot hide one live row without hiding newer ones, so the per-row key form exists for
// exactly that. Same auth posture as workers/retire (the outer pipeline gates auth uniformly).
async function handleNativeSubagentsClear(req, res, sessionId) {
  const rt = S._deps.nativeSubagentRuntime && S._deps.nativeSubagentRuntime();
  if (!rt) return S._deps.sendJsonResponse(res, 503, { error: 'unavailable' });
  let id = '';
  try { id = decodeURIComponent(String(sessionId || '')); }
  catch { return S._deps.sendJsonResponse(res, 400, { error: 'bad_request' }); }
  if (!id || !S._deps.getSession(id)) return S._deps.sendJsonResponse(res, 404, { error: 'not_found' });
  let body;
  try {
    body = await S._deps.readJsonRequestBody(req, { limitBytes: 16 * 1024 });
  } catch {
    /* expected: an unreadable body is the caller's 400, not a server fault */
    return S._deps.sendJsonResponse(res, 400, { error: 'bad_request', reason: 'invalid_json' });
  }
  const b = body && typeof body === 'object' ? body : {};
  let options = {};
  if (b.keys !== undefined) {
    // ≤ 200 non-empty strings; anything else is a caller error, never silently coerced.
    if (!Array.isArray(b.keys) || b.keys.length > 200
        || b.keys.some((key) => typeof key !== 'string' || key.length === 0)) {
      return S._deps.sendJsonResponse(res, 400, { error: 'invalid_keys' });
    }
    options = { keys: b.keys };
  }
  const result = await rt.clear(id, options);
  if (options.keys) return S._deps.sendJsonResponse(res, 200, { ok: true, hidden: Number(result && result.hidden) || 0 });
  return S._deps.sendJsonResponse(res, 200, { ok: true, clearedAtMs: result && result.clearedAtMs });
}

// POST /api/sessions/workers/retire -- hide finished (terminal, not yet hidden) delegated
// workers now, through retireWorkerLater's single timer authority. Never kills a process and
// never touches a non-worker id. Body: { ids?: string[], lead?: string }.
async function handleWorkersRetire(req, res) {
  let body;
  try {
    body = await S._deps.readJsonRequestBody(req, { limitBytes: 64 * 1024 });
  } catch {
    /* expected: an unreadable body is the caller's 400, not a server fault */
    return S._deps.sendJsonResponse(res, 400, { error: 'bad_request', reason: 'invalid_json' });
  }
  const b = body && typeof body === 'object' ? body : {};
  const hasIds = Array.isArray(b.ids);
  const hasLead = typeof b.lead === 'string';
  if ((b.ids !== undefined && !hasIds) || (b.lead !== undefined && !hasLead) || (!hasIds && !hasLead)) {
    return S._deps.sendJsonResponse(res, 400, { error: 'bad_request', reason: 'ids_or_lead_required' });
  }
  if (hasIds && b.ids.length > 200) {
    return S._deps.sendJsonResponse(res, 400, { error: 'bad_request', reason: 'too_many_ids' });
  }
  // A box-owned lead's workers are retired on the box that owns them.
  if (await S.remoteMachineCatalog.forwardWorkersRetireRequest(req, res, b, S._deps)) return undefined;
  const ids = [];
  if (hasIds) {
    for (const raw of b.ids) {
      const id = String(raw == null ? '' : raw).trim();
      if (id && !ids.includes(id)) ids.push(id);
    }
  }
  const lead = hasLead ? b.lead.trim() : '';
  if (!ids.length && !lead) {
    return S._deps.sendJsonResponse(res, 400, { error: 'bad_request', reason: 'ids_or_lead_required' });
  }
  const retired = [];
  const refused = [];
  for (const id of ids) {
    const row = S._deps.dbModule.getWorkerSession(id);
    if (!row) refused.push({ id, reason: 'not_worker' });
    else if (row.hidden_at) refused.push({ id, reason: 'already_hidden' });
    else if (!row.terminal_at) refused.push({ id, reason: 'live' });
    else {
      S._deps.delegateWorker.retireWorkerLater(id, { hideAtMs: Date.now(), reason: 'user' });
      retired.push(id);
    }
  }
  const out = { retired, refused };
  if (lead) {
    const { hideTerminalWorkersOfLead } = require('../../../session-create/worker-lead-close');
    const n = await hideTerminalWorkersOfLead(lead, {
      dbModule: S._deps.dbModule,
      retireWorkerLater: S._deps.delegateWorker.retireWorkerLater,
    });
    out.lead = { id: lead, retired: n };
  }
  return S._deps.sendJsonResponse(res, 200, out);
}

// transcript_files is the FIREHOSE domain: resolve it by table, never through the core handle.
// Every host holding a copy of one of this session's transcripts, per agent session.
function _sessionTranscriptReplicas(dbModule, agents) {
  const ids = (Array.isArray(agents) ? agents : []).map((a) => String(a.agent_session_id || '').trim()).filter(Boolean);
  if (!ids.length) return [];
  try {
    return dbModule.dbFor('sync_transcript_replicas')
      .prepare(`SELECT agent_session_id, instance_id, jsonl_path, sha256, bytes, written_at FROM sync_transcript_replicas WHERE agent_session_id IN (${ids.map(() => '?').join(', ')}) ORDER BY written_at DESC, instance_id ASC`)
      .all(...ids)
      .map((row) => ({
        agentSessionId: String(row.agent_session_id || ''), instanceId: String(row.instance_id || ''), jsonlPath: String(row.jsonl_path || ''),
        sha256: String(row.sha256 || ''), bytes: Number(row.bytes) || 0, writtenAt: String(row.written_at || ''),
      }));
  } catch { return []; /* expected: an older database has no replica table — the map still answers */ }
}

function _agentTranscriptFiles(dbModule, agentSessionId) {
  try {
    return dbModule.dbFor('transcript_files')
      .prepare('SELECT jsonl_path, size, mtime_ms, offset, status FROM transcript_files WHERE agent_session_id = ? ORDER BY updated_at DESC, jsonl_path ASC')
      .all(String(agentSessionId || ''))
      .map((row) => ({
        jsonlPath: String(row.jsonl_path || ''), size: Number(row.size) || 0, mtimeMs: Number(row.mtime_ms) || 0,
        offset: Number(row.offset) || 0, status: String(row.status || ''),
      }));
  } catch { return []; /* expected: an unreadable transcript map reports no files rather than failing the whole route */ }
}

// GET /api/sessions/:id/transcripts — the 1→N agent-session → transcript-file
// map for one CTM session plus its origin classification, so a client can say WHERE a transcript lives
// and which copy is here. Read rule: pure DB, no filesystem, no step-up, no mutation.
function handleSessionTranscripts(res, ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  const dbModule = S._deps.dbModule || {};
  let identity = null;
  try { identity = id && typeof dbModule.getSessionIdentity === 'function' ? dbModule.getSessionIdentity(id) : null; }
  catch { identity = null; /* expected: an unreadable session is a 404, never a 500 */ }
  if (!identity || !identity.ctm) return S._deps.sendJsonResponse(res, 404, { ok: false, error: 'session_not_found' });
  const instanceIdentity = require('../../../instance-identity-access').getInstanceIdentity({ required: false });
  const facts = require('../../../resume-origin-facts').resumeOriginFacts(dbModule, id, { instanceIdentity });
  return S._deps.sendJsonResponse(res, 200, {
    ok: true,
    ctmSessionId: id,
    originInstanceId: String(identity.ctm.origin_instance_id || ''),
    thisInstanceId: String(instanceIdentity?.instanceId || ''),
    origin: facts.origin,
    originHostname: facts.originHostname,
    agents: (Array.isArray(identity.agents) ? identity.agents : []).map((agent) => ({
      agentSessionId: String(agent.agent_session_id || ''),
      provider: String(agent.provider || ''),
      originInstanceId: String(agent.origin_instance_id || ''),
      hostname: String(agent.hostname || ''),
      providerResumeId: String(agent.provider_resume_id || ''),
      jsonlPath: String(agent.jsonl_path || ''),
      fileSize: Number(agent.file_size) || 0,
      modifiedAt: String(agent.modified_at || ''),
      files: _agentTranscriptFiles(dbModule, agent.agent_session_id),
    })),
    replicas: _sessionTranscriptReplicas(dbModule, identity.agents),
  });
}

function register() {
  S.registerApiRoutes('sessions', [
    { method: 'GET', path: '/api/recent-sessions', handler: require('../../../remote-machine-proxy').machineRouted('GET /api/recent-sessions', require('../../../fleet-session-list-routes').fleetRouted('GET /api/recent-sessions', (req, res, url) => S._deps._perfWrap('apiRecentSessions', S._deps.apiRecentSessions)(req, res, url), require('../../../fleet-session-list-routes').FLEET_LIST_ROUTES['GET /api/recent-sessions'], { programDeps: {} })) },
    { method: 'GET', path: '/api/smart-routing/sessions', handler: (req, res, url) => S._deps._perfWrap('apiSmartRoutingSessions', S._deps.apiSmartRoutingSessions)(req, res, url) },
    { method: 'POST', path: '/api/smart-routing/route', handler: (req, res, url) => S._deps._perfWrap('apiSmartRoutingRoute', S._deps.apiSmartRoutingRoute)(req, res, url) },
    {
      method: 'POST',
      regex: /^\/api\/sessions\/([^/]+)\/attention-dismiss$/,
      // The
      // phone's "move to Ready / restore" for the session it is looking at. A MIRROR session's
      // attention row belongs to the BOX that owns the session (the hub holds no row for the id),
      // so the lifecycle forwarder dials the box's own route with the caller's body and returns the
      // box's status+body verbatim — never a hub-local write for a session this hub does not own. A
      // local/unclaimed id returns false and the SAME local handler runs below, unread-stream
      // included, exactly like the pin/park/wake row further down (its call shape is copied here).
      handler: async (req, res, url, params) => {
        // The id
        // is DECODED before the mirror lookup, exactly as the pin/park/wake row below does it — the
        // forwarder's lookup is keyed on the real session id, while the local handler keeps the raw
        // segment (apiSessionAttentionDismiss decodes it itself). A malformed escape is the same 400
        // the neighbours answer. A local/unknown id is not a mirror, so the forwarder returns false
        // without reading the stream and the local handler below runs byte-identically.
        let sessionId = '';
        try { sessionId = decodeURIComponent(params['1'] || ''); }
        catch { return S._deps.sendJsonResponse(res, 400, { ok: false, error: 'invalid_session_id' }); }
        if (await S.remoteMachineCatalog.forwardLifecycleRequest(req, res, sessionId, 'attention-dismiss')) return undefined;
        return S._deps.apiSessionAttentionDismiss(req, res, url, params['1']);
      },
    },
    { method: 'GET', path: '/api/sessions/standup', handler: (req, res, url) => S._deps._perfWrap('apiSessionStandup', S._deps.apiSessionStandup)(req, res, url) },
    // Deep-search adapter over
    // the standup dashboard — thin wrapper around lib/standup-search-adapter.js, registered next
    // to the standup route it partitions against. Same auth posture as /api/sessions/standup
    // (no additional token check here — the outer request pipeline gates auth uniformly).
    { method: 'GET', path: '/api/sessions/standup/search', handler: (req, res, url) => S._deps._perfWrap('apiStandupSearch', S._deps.apiStandupSearch)(req, res, url) },
    { method: 'GET', path: '/api/sessions/git-status', handler: (req, res, url) => S._deps.apiSessionsGitStatus(req, res, url) },
    { method: 'GET', path: '/api/session/prompt-version', handler: (req, res, url) => S._deps._perfWrap('apiSessionPromptVersion', S._deps.apiSessionPromptVersion)(req, res, url) },
    // The
    // phone's prompt history for a session the phone is looking at. The session id rides the `?id=`
    // query — exactly like the Conv read one line below — so the dispatch passes that value as
    // serveMirrorOrLocal's session id. A BOX-owned (mirror) session's prompts live on the box that
    // runs it (the hub holds no row for the id), so the hub forwards the byte-identical request
    // through the closed FORWARDED_SESSION_ROUTES set; a local/unclaimed id runs the SAME local
    // handler in the same tick, byte-identically to before.
    { method: 'GET', path: '/api/session/prompts', handler: (req, res, url) => S.remoteSessionForward.serveMirrorOrLocal(req, res, url, url.searchParams.get('id'), (r, s, u) => S._deps._perfWrap('apiSessionPrompts', S._deps.apiSessionPrompts)(r, s, u)) },
    { method: 'GET', path: '/api/session/message-content', handler: (req, res, url) => S._deps._perfWrap('apiSessionMessageContent', S._deps.apiSessionMessageContent)(req, res, url) },
    { method: 'GET', path: '/api/session/messages', handler: require('../../../remote-machine-proxy').machineRouted('GET /api/session/messages', (req, res, url) => S.remoteSessionForward.serveMirrorOrLocal(req, res, url, url.searchParams.get('id'), (r, s, u) => S._deps._perfWrap('apiSessionMessages', S._deps.apiSessionMessages)(r, s, u))) },
    { method: 'GET', path: '/api/session/runtime-diagnostics', handler: (req, res, url) => S._deps.apiSessionRuntimeDiagnostics(req, res, url) },
    // Serve paged rows out of the on-disk scrollback archive (lib/scrollback-archive-store.js).
    {
      method: 'GET',
      regex: /^\/api\/session\/([^/]+)\/scrollback$/,
      handler: (req, res, url, params) => S.remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'], S._deps.apiSessionScrollbackArchive),
    },
    // The transcript-session sibling of the scrollback
    // archive route above -- pages rendered rollout-history windows on demand instead of
    // archive rows.
    {
      method: 'GET',
      regex: /^\/api\/session\/([^/]+)\/history-window$/,
      handler: (req, res, url, params) => S.remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'], S._deps.apiSessionHistoryWindow),
    },
    {
      method: 'GET',
      regex: /^\/api\/session\/([^/]+)\/painted-rows$/,
      handler: (req, res, url, params) => S.remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'], S._deps.apiSessionPaintedRows),
    },
    { method: 'GET', path: '/api/session/export', handler: (req, res, url) => S._deps.apiSessionExport(req, res, url) },
    { method: 'DELETE', path: '/api/session', handler: (req, res, url) => S._deps.apiDeleteSession(req, res, url) },
    { method: 'POST', path: '/api/session/truncate', handler: (req, res, url) => S._deps.apiTruncateSession(req, res, url) },
    { method: 'POST', path: '/api/session/star', handler: (req, res) => S._deps.apiSessionStar(req, res) },
    { method: 'POST', path: '/api/sessions/clean-empty', handler: (req, res) => S._deps.apiCleanEmptySessions(req, res) },
    { method: 'GET', path: '/api/sessions/integrity', handler: (req, res) => functions1.handleSessionsIntegrity(req, res) },
    { method: 'POST', path: '/api/sessions/integrity/fix', handler: (req, res) => functions1.handleSessionsIntegrityFix(req, res) },
    { method: 'GET', path: '/api/sessions/relink-audit', handler: (req, res) => functions1.handleSessionsRelinkAudit(req, res) },
    { method: 'GET', path: '/api/sessions/search', handler: require('../../../remote-machine-proxy').machineRouted('GET /api/sessions/search', require('../../../fleet-session-list-routes').fleetRouted('GET /api/sessions/search', (req, res, url) => S._deps.apiSessionSearch(req, res, url), require('../../../fleet-session-list-routes').FLEET_LIST_ROUTES['GET /api/sessions/search'])) },
    { method: 'GET', path: '/api/sessions/search-status', handler: (req, res) => S._deps.apiSessionSearchStatus(res) },
    { method: 'POST', path: '/api/sessions/ai-search', handler: (req, res) => S._deps.apiAiSearch(req, res) },
    { method: 'POST', path: '/api/sessions/analyze', handler: (req, res) => S._deps.apiAnalyzeSessions(req, res) },
    { method: 'GET', path: '/api/sessions/analysis', handler: (req, res) => S._deps.apiGetAnalysis(req, res) },
    { method: 'POST', path: '/api/sessions/generate-titles', handler: (req, res) => S._deps.apiGenerateTitles(req, res) },
    { method: 'POST', path: '/api/sessions/rename', handler: (req, res) => S._deps.apiRenameSession(req, res) },
    { method: 'POST', path: '/api/sessions/workers/retire', handler: (req, res) => handleWorkersRetire(req, res) },
    // The native clear cutoff, the native/worker transcript reviews and the worker-retire call
    // below all answer from the BOX that owns a mirror session (the hub holds no row for the id).
    // A local/unclaimed id runs its handler in the same tick, unchanged.
    { method: 'POST', regex: /^\/api\/sessions\/([^/]+)\/native-subagents\/clear$/,
      handler: (req, res, url, params) => S.remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'],
        (q, s, u, id) => handleNativeSubagentsClear(q, s, id)) },
    {
      method: 'GET',
      regex: /^\/api\/sessions\/([^/]+)\/native-subagents\/([^/]+)\/messages$/,
      handler: (req, res, url, params) => S.remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'],
        () => S.serveNativeSubagentReview({
          req, res, url, leadId: params['1'], key: params['2'],
          getSession: S._deps.getSession,
          getRuntime: S._deps.nativeSubagentRuntime,
          runReadPoolOp: S._deps._runReadPoolOp,
          dbPath: S._deps.dbModule.getDbPath(),
          cursorSecret: S._deps.nativeReviewCursorSecret,
          sendJsonResponse: S._deps.sendJsonResponse,
        })),
    },
    // An EXITED routed worker's own
    // provider transcript, keyed by the WORKER id only. Same reader, response shape, error map,
    // deadline, read-pool op and cursor secret as the native GET above; the difference is the
    // resolver, which proves ownership from worker_sessions + exactly one agent_sessions row.
    {
      method: 'GET',
      regex: /^\/api\/sessions\/([^/]+)\/worker-transcript\/messages$/,
      handler: (req, res, url, params) => S.remoteSessionForward.serveMirrorOrLocal(req, res, url, params['1'],
        () => S.serveNativeSubagentReview({
          req, res, url, leadId: params['1'], key: null,
          resolveTarget: (lead) => S.resolveWorkerTranscriptTarget(lead, {
            getWorkerSession: S._deps.dbModule.getWorkerSession,
            listWorkerTranscriptRows: S._deps.dbModule.listWorkerTranscriptRows,
          }),
          runReadPoolOp: S._deps._runReadPoolOp,
          dbPath: S._deps.dbModule.getDbPath(),
          cursorSecret: S._deps.nativeReviewCursorSecret,
          sendJsonResponse: S._deps.sendJsonResponse,
        })),
    },
    { method: 'POST', path: '/api/sessions/resume-cwd', handler: (req, res) => S._deps.apiResumeCwd(req, res) },
    // Regex carries a method CHECK at the legacy call site (POST or GET
    // only) -- unlike models.js's method-unchecked routes, registering as
    // '*' here would swallow a third method (e.g. PUT) that the original
    // code let fall through the chain to whatever ran next (models.js's own
    // header explains why that distinction matters). Register once per
    // accepted method against the same regex/handler instead.
    ...['POST', 'GET'].map((method) => ({
      method,
      regex: /^\/api\/sessions\/([^/]+)\/best-of$/,
      handler: (req, res, url, params) => {
        let sourceSessionId = '';
        try { sourceSessionId = decodeURIComponent(params['1'] || ''); }
        catch { return S._deps.sendJsonResponse(res, 400, { ok: false, error: 'Invalid session id', code: 'BEST_OF_INVALID_SESSION_ID' }); }
        return req.method === 'POST'
          ? S._deps.apiBestOfLaunch(req, res, sourceSessionId)
          : S._deps.apiBestOfList(req, res, sourceSessionId);
      },
    })),
    ...['GET', 'POST'].map((method) => ({
      method,
      regex: /^\/api\/best-of\/([^/]+)(?:\/(refresh|pick))?$/,
      handler: (req, res, url, params) => {
        let groupId = '';
        try { groupId = decodeURIComponent(params['1'] || ''); }
        catch { return S._deps.sendJsonResponse(res, 400, { ok: false, error: 'Invalid group id', code: 'BEST_OF_INVALID_GROUP_ID' }); }
        return S._deps.apiBestOfGroup(req, res, groupId, params['2'] || '');
      },
    })),
    {
      method: 'POST',
      regex: /^\/api\/sessions\/([^/]+)\/workspace$/,
      handler: (req, res, url, params) => {
        let workspaceSessionId = '';
        try {
          workspaceSessionId = decodeURIComponent(params['1'] || '');
        } catch (_) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Invalid session id', code: 'SESSION_WORKSPACE_INVALID_ID' }));
          return;
        }
        return S._deps.apiSessionWorkspace(req, res, workspaceSessionId);
      },
    },
    { method: 'POST', path: '/api/sessions/resume', handler: (req, res) => S._deps.apiResumeSession(req, res) },
    // The dead
    // adopted host's "Resume N sessions" control. Static path, registered beside its siblings so
    // the `:id` regexes below never see it.
    { method: 'POST', path: '/api/sessions/resume-deferred', handler: (req, res) => S._deps.apiResumeDeferredSessions(req, res) },
    {
      // POST /api/sessions/:id/park, /api/sessions/:id/pin, /api/sessions/:id/wake
      method: 'POST',
      regex: /^\/api\/sessions\/([^/]+)\/(park|revive|pin|wake)$/,
      handler: async (req, res, url, params) => {
        let sessionId = '';
        try { sessionId = decodeURIComponent(params['1'] || ''); }
        catch { return S._deps.sendJsonResponse(res, 400, { ok: false, error: 'invalid_session_id' }); }
        // A MIRROR session's lifecycle action belongs to the
        // BOX — the relayed frame carries the ORIGINAL id, and the box's own handler is the one
        // that owns the PTY. A local session is untouched: the lookup misses and the existing
        // handler below runs byte-identically. An unreachable box is a 503 machine_unreachable,
        // never a local act on a session this hub does not have.
        if (await S.remoteMachineCatalog.forwardLifecycleRequest(req, res, sessionId, params['2'])) return undefined;
        if (params['2'] === 'park') return S._deps.apiSessionPark(req, res, sessionId);
        if (params['2'] === 'pin') return S._deps.apiSessionPin(req, res, sessionId);
        if (params['2'] === 'wake') return S._deps.apiSessionWake(req, res, sessionId);
        return S._deps.apiSessionRevive(req, res, sessionId);
      },
    },
    { method: 'POST', regex: /^\/api\/sessions\/([^/]+)\/background\/([^/]+)\/stop$/, handler: (req, res, url, params) => require('../../../background-stop').handleStopRequest(req, res, params, S._deps) },
    { method: 'POST', path: '/api/sessions/attach', handler: (req, res) => S._deps.apiAttachSession(req, res) },
    { method: 'POST', path: '/api/sessions/repoint', handler: (req, res) => functions1.handleSessionsRepoint(req, res) },
    {
      method: 'POST',
      regex: /^\/api\/sessions\/([^/]+)\/interrupt$/,
      handler: (req, res, url, params) => functions1.handleSessionInterrupt(res, decodeURIComponent(params['1'])),
    },
    {
      method: 'POST',
      regex: /^\/api\/sessions\/([^/]+)\/workflow-(match|route|outcome)$/,
      handler: (req, res, url, params) => functions1.handleSessionWorkflow(req, res, decodeURIComponent(params['1']), params['2']),
    },
    {
      method: 'POST',
      regex: /^\/api\/sessions\/([^/]+)\/submit-prompt$/,
      handler: (req, res, url, params) => functions1.handleSubmitPrompt(req, res, decodeURIComponent(params['1']), url),
    },
    {
      method: 'POST',
      regex: /^\/api\/sessions\/([^/]+)\/worker-resume$/,
      handler: (req, res, url, params) => functions1.handleWorkerResume(req, res, decodeURIComponent(params['1'])),
    },
    { method: 'POST', regex: /^\/api\/sessions\/([^/]+)\/worker-stop$/, handler: (req, res, url, params) => functions1.handleWorkerStop(req, res, decodeURIComponent(params['1'])) },
    // Lead-model switch: relaunch in place with a one-shot model flag, confirmed by the next
    // turn. A MIRROR id is forwarded to its box first.
    { method: 'POST', regex: /^\/api\/sessions\/([^/]+)\/lead-model$/, handler: (req, res, url, params) => functions1.leadModelRoute(req, res, params, 'switch') },
    { method: 'GET', regex: /^\/api\/sessions\/([^/]+)\/lead-model\/options$/, handler: (req, res, url, params) => functions1.leadModelRoute(req, res, params, 'options') },
    { method: 'GET', regex: /^\/api\/sessions\/([^/]+)\/lead-model\/request$/, handler: (req, res, url, params) => functions1.leadModelRoute(req, res, params, 'request') },
    { method: 'DELETE', regex: /^\/api\/sessions\/([^/]+)\/lead-model\/request$/, handler: (req, res, url, params) => functions1.leadModelRoute(req, res, params, 'request-cancel') },
    { method: 'POST', path: '/api/sessions/delegate', handler: (req, res) => functions1.handleDelegateSession(req, res) },
    { method: 'POST', path: '/api/sessions/delegate/probe', handler: (req, res) => handleDelegateProbe(req, res) },
    // Lifecycle: a static path, registered ahead of the
    // `:id/worker-status` regex below so it is matched on its own segment count, never as a
    // session id lookup.
    { method: 'GET', path: '/api/sessions/delegate/admission', handler: (req, res) => functions1.handleDelegateAdmission(req, res) },
    { method: 'GET', path: '/api/sessions/delegate/parent', handler: (req, res, url) => functions1.handleDelegateParent(req, res, url) },
    // (lead-aware wait): the whole-set wait, a static path ahead of every
    // `:id` regex in this group for the same reason as the two delegate routes above.
    { method: 'GET', path: '/api/sessions/workers/wait', handler: (req, res, url) => functions1.handleWorkersWait(req, res, url) },
    {
      method: 'GET',
      regex: /^\/api\/sessions\/([^/]+)\/worker-status$/,
      handler: (req, res, url, params) => functions1.handleWorkerStatus(req, res, decodeURIComponent(params['1']), url),
    },
    // Where this session's provider transcripts live and which copy is here.
    {
      method: 'GET',
      regex: /^\/api\/sessions\/([^/]+)\/transcripts$/,
      handler: (req, res, url, params) => handleSessionTranscripts(res, decodeURIComponent(params['1'])),
    },
    // The session-group routes, in the
    // `sessions` group so they inherit this group's auth gate (the /api/sessions/rename gate).
    // The handlers, their store and their lib/session-group-merge.js authority live in
    // lib/api/session-groups.js; this file only registers them, and that module deliberately exports no
    // `register` of its own (tools/generate-route-golden.js calls `register()` on every lib/api/*.js, and a
    // second registration here would be api-router's `duplicate route registration`).
    ...require('../../session-groups').routes(),
  ]);
}
exports.handleDelegateProbe = handleDelegateProbe;
exports.handleNativeSubagentsClear = handleNativeSubagentsClear;
exports.handleWorkersRetire = handleWorkersRetire;
exports._sessionTranscriptReplicas = _sessionTranscriptReplicas;
exports._agentTranscriptFiles = _agentTranscriptFiles;
exports.handleSessionTranscripts = handleSessionTranscripts;
exports.register = register;
