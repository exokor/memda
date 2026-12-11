'use strict';

// Small ops route clusters (CTM
// row-store maintenance, hooks, OpenTelemetry install, workspaces) extracted
// from server.js's monolithic handleApi (lib/api-router.js seam,
// tests-integration/api-router-parity.test.js enforces no-drop + no-dual-dispatch).
// DISPATCH-ONLY mapping (precedent, see lib/api/services.js's header):
// each handler is a top-level `async function` declaration in server.js — the
// handler body stays put, only the route registration/dispatch wiring moves here.
//
// The four workspaces/:id/* routes below are the exception to the
// dispatch-only rule above -- the legacy chain never gave them a top-level
// function name (each was a bare inline `req.on('data'...)` body closing
// over `dbModule`), so they move here VERBATIM, same precedent as
// sessions.js's handleSessionsIntegrity/handleSessionsRepoint (see that
// file's header). `dbModule` is threaded through configure() for exactly
// these four handlers.
//
// Eight more small singles join this file --
// GET /api/projects, /api/path-suggest, /api/rules, /api/rules/list, POST
// /api/path-status, PUT /api/rules (all six DISPATCH-ONLY, top-level
// function names already existed: apiGetProjects/apiPathSuggest/
// apiPathStatus/apiGetRules/apiPutRules/apiListRules) plus two VERBATIM
// bodies that never had a top-level name: GET /api/debug/clients (reads
// `wss.clients` live -- `wss` is a stable const, never reassigned, so
// threading it through configure() is safe even though the Set's contents
// change per-request) and POST /api/conversation/debt/redrive.
// DELETE /api/hooks/:id (apiDeleteHook) also joins here, alongside this
// module's pre-existing GET/POST /api/hooks (apiHooksGet/apiHooksPost) --
// same family, one more method+shape. POST /api/restart/ctm (apiRestartCtm)
// rounds out the DISPATCH-ONLY additions.

const { registerApiRoutes } = require('../api-router');
const remoteMachineProxy = require('../remote-machine-proxy');
const { noteCreateIntent, noteCreateIntentIfLocal } = require('../create-intent-lease');
const screenProbeRequestsDefault = require('../screen-probe-requests').singleton;

let _deps = null;

// The probe body is one small JSON
// object, so it is read here with its own tiny bound rather than reaching for a server-level body
// helper (misc-ops' deps carry none, and the route cluster stays self-contained).
const MAX_PROBE_BODY_BYTES = 4096;

function _readJsonBody(req, limitBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => { if (settled) return; settled = true; resolve(value); };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        finish(null);
        if (typeof req.resume === 'function') req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        /* expected: a malformed probe body resolves null and the route answers 400 */
        finish(null);
      }
    });
    req.on('error', () => { /* expected: a socket error while reading the probe body resolves null */ finish(null); });
  });
}

// Remote machine hub: a picker request naming another machine (?machine= or
// X-CTM-Machine) is answered from that box; every other request is the unchanged local handler.
function _machineRouted(route, local) {
  return (req, res, url) => (remoteMachineProxy.isMachineRouted(req, url)
    ? remoteMachineProxy.maybeProxyMachineRequest(req, res, url, { route })
      .then((handled) => (handled ? undefined : local(req, res, url)))
    : local(req, res, url));
}

function configure({
  apiCtmCoopJobsStatus,
  apiCtmSessionRowsStatus,
  apiCtmRetireLegacyStores,
  apiCtmVacuum,
  apiHooksGet,
  apiHooksPost,
  apiOtelStatus,
  apiOtelPromptDismiss,
  apiOtelPlanInstall,
  apiOtelInstall,
  apiOtelUninstall,
  dbModule,
  apiGetProjects,
  apiPathSuggest,
  apiPathStatus,
  apiGetRules,
  apiPutRules,
  apiListRules,
  apiDeleteHook,
  apiRestartCtm,
  restartGuardSnapshot,
  proxyPreflight,
  wss,
  clientBuildDiagnosticDetails,
  attachedSessionIds,
  isLocalhost,
  isLocalOrVerifiedOwner,
  _runCtmDbWorkerOp,
  _clearConversationFreshnessDebt,
  requestTargetedConversationImport,
  requestConversationImport,
  screenProbeRequests,
} = {}) {
  _deps = {
    apiCtmCoopJobsStatus,
    apiCtmSessionRowsStatus,
    apiCtmRetireLegacyStores,
    apiCtmVacuum,
    apiHooksGet,
    apiHooksPost,
    apiOtelStatus,
    apiOtelPromptDismiss,
    apiOtelPlanInstall,
    apiOtelInstall,
    apiOtelUninstall,
        dbModule,
    apiGetProjects,
    apiPathSuggest,
    apiPathStatus,
    apiGetRules,
    apiPutRules,
    apiListRules,
    apiDeleteHook,
    apiRestartCtm,
    restartGuardSnapshot,
    proxyPreflight,
    wss,
    clientBuildDiagnosticDetails,
    attachedSessionIds,
    isLocalhost,
    isLocalOrVerifiedOwner,
    _runCtmDbWorkerOp,
    _clearConversationFreshnessDebt,
    requestTargetedConversationImport,
    requestConversationImport,
    screenProbeRequests: screenProbeRequests || screenProbeRequestsDefault,
  };
}

// Verbatim move of the legacy GET /api/debug/clients inline body.
function handleDebugClients(req, res) {
  const allowed = typeof _deps.isLocalOrVerifiedOwner === 'function'
    ? _deps.isLocalOrVerifiedOwner(req)
    : !!_deps.isLocalhost?.(req);
  if (!allowed) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'localhost_or_owner_required' }));
    return;
  }
  try {
    const clients = [];
    for (const client of _deps.wss.clients) {
      const build = client.clientBuild || null;
      clients.push({
        clientId: client.clientId || null,
        connectedAt: client.connectedAt || null,
        build,
        ..._deps.clientBuildDiagnosticDetails(build || {}),
        attachedSessionIds: _deps.attachedSessionIds(client, { limit: 50 }),
        readyState: client.readyState,
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, generatedAt: Date.now(), clients }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  }
}

// POST
// /api/debug/screen-probe — ask every LOCAL page socket that views the session for a live screen
// sample and collect the replies. Loopback-only, the same auth shape as GET /api/debug/clients.
//
// A box session viewed from the hub is a MIRROR on the hub, so the page socket that views it lives
// on the HUB and declares it in `ws.viewing` (lib/ws/lifecycle.js's handleView; the only per-socket
// view truth). This route therefore matches on `ws.viewing`, not on the local session map — a hub
// route answers for a box-owned session exactly as if it were local.
async function handleScreenProbe(req, res) {
  const respond = (status, payload) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  const allowed = typeof _deps.isLocalOrVerifiedOwner === 'function'
    ? _deps.isLocalOrVerifiedOwner(req)
    : !!_deps.isLocalhost?.(req);
  if (!allowed) {
    respond(403, { ok: false, error: 'localhost_or_owner_required' });
    return;
  }
  const body = await _readJsonBody(req, MAX_PROBE_BODY_BYTES);
  const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!sessionId) {
    respond(400, { ok: false, error: 'sessionId_required' });
    return;
  }
  const registry = _deps.screenProbeRequests;
  if (!registry || typeof registry.begin !== 'function') {
    respond(500, { ok: false, error: 'probe_registry_unavailable' });
    return;
  }
  // A second probe for the session inside 2 s is refused WITHOUT stamping the window, so a
  // rejected probe cannot keep extending its own rate limit.
  if (registry.tooSoon(sessionId)) {
    respond(429, { ok: false, error: 'probe_too_soon' });
    return;
  }
  const targets = [];
  const clients = (_deps.wss && _deps.wss.clients) || [];
  for (const client of clients) {
    if (!client || client.readyState !== 1) continue;
    if (!(client.viewing instanceof Set) || !client.viewing.has(sessionId)) continue;
    targets.push(client);
  }
  if (!targets.length) {
    respond(404, { ok: false, error: 'no_local_viewer' });
    return;
  }
  const { requestId, done } = registry.begin(sessionId, targets.length);
  for (const target of targets) {
    try {
      target.send(JSON.stringify({ type: 'screen-probe-request', id: sessionId, requestId }));
    } catch {
      /* expected: a socket that throws on send is reported by its missing reply, never by a failed probe */
    }
  }
  // Wait <= 3000 ms (the registry's own done promise) for the page replies; the recorded
  // `client-screen-probe` rows are written by lib/client-diag-handler.js as each reply arrives.
  const replies = await done;
  respond(200, { ok: true, requestId, sockets: targets.length, replies });
}

// Verbatim move of the legacy POST /api/conversation/debt/redrive inline body.
async function handleConversationDebtRedrive(req, res, url) {
  const allowed = typeof _deps.isLocalOrVerifiedOwner === 'function'
    ? _deps.isLocalOrVerifiedOwner(req) : _deps.isLocalhost(req);
  if (!allowed) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'localhost only' }));
    return;
  }
  const sourceId = String(url.searchParams.get('source') || '').trim();
  if (!sourceId) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'missing source' }));
    return;
  }
  const changed = await _deps._runCtmDbWorkerOp('runDbMutation', {
    action: 'redriveConversationSourceDebt',
    args: [sourceId],
  }, { timeoutMs: 10_000, priority: 'high' });
  _deps._clearConversationFreshnessDebt(sourceId);
  void _deps.requestTargetedConversationImport([sourceId], 'conversation-debt-redrive', {
    priority: 'high',
    cursorOnly: false,
  }).catch((error) => {
    console.error(`[conversation-debt] redrive failed for ${sourceId}:`, error.message);
  });
  _deps.requestConversationImport('conversation-debt-redrive');
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, sourceId, changed: Number(changed || 0) }));
}

function register() {
  registerApiRoutes('restart', [
    { method: 'GET', path: '/api/restart/ctm/preflight', handler: async (req, res) => {
      // The model-proxy verdict is a live probe of the
      // proxy's record and /_health, so it is awaited here and injected into the otherwise-sync snapshot.
      const proxy = await _deps.proxyPreflight();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, preflight: _deps.restartGuardSnapshot(Date.now(), { proxy }).preflight }));
    } },
  ]);
  registerApiRoutes('misc-ops', [
    { method: 'GET', path: '/api/ctm/coop-jobs-status', handler: (req, res, url) => _deps.apiCtmCoopJobsStatus(req, res, url) },
    { method: 'GET', path: '/api/ctm/session-rows-status', handler: (req, res, url) => _deps.apiCtmSessionRowsStatus(req, res, url) },
    { method: 'POST', path: '/api/ctm/retire-legacy-stores', handler: (req, res, url) => _deps.apiCtmRetireLegacyStores(req, res, url) },
    { method: 'POST', path: '/api/ctm/vacuum', handler: (req, res, url) => _deps.apiCtmVacuum(req, res, url) },
    { method: 'GET', path: '/api/hooks', handler: (req, res, url) => _deps.apiHooksGet(req, res, url) },
    { method: 'POST', path: '/api/hooks', handler: (req, res, url) => _deps.apiHooksPost(req, res, url) },
    { method: 'GET', path: '/api/otel/status', handler: (req, res, url) => _deps.apiOtelStatus(req, res, url) },
    { method: 'GET', path: '/api/otel/plan-install', handler: (req, res, url) => _deps.apiOtelPlanInstall(req, res, url) },
    { method: 'POST', path: '/api/otel/prompt-dismiss', handler: (req, res, url) => _deps.apiOtelPromptDismiss(req, res, url) },
    { method: 'POST', path: '/api/otel/install', handler: (req, res, url) => _deps.apiOtelInstall(req, res, url) },
    { method: 'POST', path: '/api/otel/uninstall', handler: (req, res, url) => _deps.apiOtelUninstall(req, res, url) },
    // The new-session modal's three picker calls note a create intent on the machine
    // that ANSWERS them. The note sits in the `local` arrow, so the `_machineRouted` proxy branch
    // (a request naming another box) never notes here -- the box that would restart is the box
    // that notes, and a hub must not hold its own restart for a peer's create.
    //
    // The two GET pickers use `noteCreateIntentIfLocal`, so only a
    // provably same-origin (the CTM page's own fetch) or non-browser caller arms the lease — a blind
    // cross-site GET (an image or a navigation from a no-referrer page) no longer postpones a
    // restart. The modal's fetch carries `Sec-Fetch-Site: same-origin`, so the owner's own flow is
    // unchanged. POST /api/path-status keeps the unconditional note: a public site cannot POST.
    { method: 'GET', path: '/api/projects', handler: _machineRouted('GET /api/projects', (req, res) => { noteCreateIntentIfLocal('GET /api/projects', req); return _deps.apiGetProjects(req, res); }) },
    { method: 'GET', path: '/api/path-suggest', handler: _machineRouted('GET /api/path-suggest', (req, res, url) => { noteCreateIntentIfLocal('GET /api/path-suggest', req); return _deps.apiPathSuggest(req, res, url); }) },
    { method: 'POST', path: '/api/path-status', handler: _machineRouted('POST /api/path-status', (req, res) => { noteCreateIntent('POST /api/path-status', req); return _deps.apiPathStatus(req, res); }) },
    { method: 'GET', path: '/api/rules', handler: (req, res, url) => _deps.apiGetRules(req, res, url) },
    { method: 'PUT', path: '/api/rules', handler: (req, res) => _deps.apiPutRules(req, res) },
    { method: 'GET', path: '/api/rules/list', handler: (req, res) => _deps.apiListRules(req, res) },
    { method: 'GET', path: '/api/debug/clients', handler: (req, res) => handleDebugClients(req, res) },
    // The live screen probe. Same loopback-only auth shape as the row above.
    { method: 'POST', path: '/api/debug/screen-probe', handler: (req, res) => handleScreenProbe(req, res) },
    { method: 'POST', path: '/api/conversation/debt/redrive', handler: (req, res, url) => handleConversationDebtRedrive(req, res, url) },
    { method: 'POST', path: '/api/restart/ctm', handler: (req, res) => _deps.apiRestartCtm(req, res) },
    { method: 'DELETE', prefix: '/api/hooks/', handler: (req, res) => _deps.apiDeleteHook(req, res) },
  ]);
}

module.exports = { configure, register, handleDebugClients, handleScreenProbe, handleConversationDebtRedrive };
