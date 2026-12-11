'use strict';

const { registerApiRoutes } = require('../api-router');
const remoteMachineCatalog = require('../remote-machine-catalog');
const { isMachineRouted, machineRouted } = require('../remote-machine-proxy');
const {
  proxyLoopReason, respondSelfProxy,
} = require('../memda-self-proxy-guard');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

async function handleHistoryRepairMetrics(req, res) {
  void req;
  try {
    const health = await _deps.runReadPoolOp('readMemdaProjectionManifestHealth', {
      dbPath: _deps.dbModule.getDbPath(),
      nowMs: _deps.now(),
    }, { requestClass: 'service', timeoutMs: 5000 });
    _deps.memdaHistoryRepairMetrics.setProjectionHealth(health);
    _deps.sendJsonResponse(res, 200, { data: _deps.memdaHistoryRepairMetrics.snapshot() });
  } catch (error) {
    _deps.errorSink.report('memda-projection-health-read', error);
    _deps.sendJsonResponse(res, 503, {
      error: 'projection_health_unavailable',
      code: String(error?.code || ''),
    });
  }
}

async function handleConversationMigrationStatus(req, res) {
  void req;
  let cutover;
  try {
    cutover = await _deps.runCtmDbWorkerOp('summarizeMemdaHistoryCutoverV2', {}, {
      priority: 'high',
      timeoutMs: 5_000,
    });
  } catch (error) {
    _deps.errorSink.report('memda-history-v2-status-read', error);
    cutover = { unavailable: true, code: String(error?.code || 'status_unavailable') };
  }
  const supervisorStatus = _deps.getMemdaHistoryMigrationRuntime()?.status?.() || {};
  _deps.sendJsonResponse(res, 200, {
    data: {
      ..._deps.buildConversationMigrationStatus(
        await _deps.readConversationMigrationJournal({
          controlDir: _deps.getConversationMigrationControlDir(),
        }),
      ),
      memdaHistoryV2: {
        cutover,
        supervisor: {
          running: supervisorStatus.running === true,
          queued: Math.max(0, Number(supervisorStatus.queued || 0)),
          blocked: Math.max(0, Number(supervisorStatus.blocked || 0)),
          inventoryRunning: supervisorStatus.inventoryRunning === true,
          lastAction: String(supervisorStatus.lastResult?.action || '').slice(0, 64),
          lastReason: String(supervisorStatus.lastResult?.reason
            || supervisorStatus.lastResult?.result?.reason || '').slice(0, 64),
          lastErrorCode: String(supervisorStatus.lastResult?.errorCode
            || supervisorStatus.lastResult?.result?.errorCode || '').slice(0, 64),
          lastInventoryErrorCode: String(supervisorStatus.lastInventoryErrorCode || '').slice(0, 64),
        },
      },
    },
  });
}

function handleLegacyMigration(req, res) {
  if (req.method === 'GET') return _deps.handleLegacyPromptPurgeMigrationApi(req, res, 'status');
  if (req.method === 'POST') return _deps.handleLegacyPromptPurgeMigrationApi(req, res, 'execute');
  return _deps.sendJsonResponse(res, 405, { error: 'method_not_allowed' });
}

// `/api/models/
// providers[...]` is a transparent byte-level proxy to Memda (proxyHttp pipes the upstream
// response straight through, CTM never parses the body) -- so a provider create/update/
// delete is detected here by method+path shape and a successful (2xx) response, not by
// reading the response. `_deps.onModelProviderMutation` is optional and best-effort: a
// missing dep or a throw must never affect the proxied response itself.
const MODEL_PROVIDER_MUTATION_RE = /^\/api\/models\/providers(?:\/[^/]+)?$/;

function _maybeNotifyProviderMutation(req, res, url) {
  if (typeof _deps.onModelProviderMutation !== 'function') return;
  if (req.method === 'GET' || req.method === 'HEAD') return;
  if (!MODEL_PROVIDER_MUTATION_RE.test(url?.pathname || '')) return;
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      try { _deps.onModelProviderMutation(); } catch { /* expected: best-effort route re-push */ }
    }
  });
}

// A delegate-model pref write (PUT /api/models/delegate-prefs, DELETE .../<scope>) is detected the same
// way. `_deps.onDelegatePrefMutation` tells every open page its cached delegate chip answer is stale.
const DELEGATE_PREF_SCOPE_RE = /^\/api\/models\/delegate-prefs\/[^/]+$/;

function _maybeNotifyDelegatePrefMutation(req, res, url) {
  if (typeof _deps.onDelegatePrefMutation !== 'function') return;
  const path = url?.pathname || '';
  const isWrite = (req.method === 'PUT' && path === '/api/models/delegate-prefs')
    || (req.method === 'DELETE' && DELEGATE_PREF_SCOPE_RE.test(path));
  if (!isWrite) return;
  res.on('finish', () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      try { _deps.onDelegatePrefMutation(); } catch { /* expected: best-effort page refresh broadcast */ }
    }
  });
}

async function handleProxy(req, res, url) {
  // Self-proxy loop guard, FIRST: no side effect and no socket for a request that would loop back
  // into this process (hop header present, or upstream port == CTM's own). lib/memda-port.js already
  // refuses an equal configured port; this catches the loops a config comparison cannot see.
  const loopReason = proxyLoopReason(req, _deps.memdaPort);
  if (loopReason) return respondSelfProxy(res, loopReason);
  _maybeNotifyProviderMutation(req, res, url);
  _maybeNotifyDelegatePrefMutation(req, res, url);
  // read + writes: a
  // box-owned session's delegate pick is read from — and its per-session / per-agent writes are
  // stored on — the box that owns it.
  if (url && (url.pathname === '/api/models/delegate-prefs' || DELEGATE_PREF_SCOPE_RE.test(url.pathname))) {
    const id = String(url.searchParams.get('ctm_session_id') || '');
    if (id && await remoteMachineCatalog.forwardDelegatePrefsRequest(req, res, id)) return undefined;
  }
  return _deps.memdaClient.proxyHttp(req, res, {
    port: _deps.memdaPort,
    unavailableContext: () => _deps.getMemdaSupervisorStatus(),
  });
}

// The nine machine-owned GitHub routes are answered by the DESTINATION machine.
//
// They arrive under the generic `/api/memda/` prefix this module already proxies LOCALLY, so the
// interception has to happen BEFORE `handleProxy` — otherwise a request that names another machine
// would be served by the hub's own Memda, which is exactly the wrong-machine credential risk
// forbids. `machineRouted` is the EXISTING idiom (the same one lib/api/sessions.js and
// lib/api/misc-ops.js use): it proxies only when the request names a machine, and otherwise runs
// the local handler unchanged. `maybeProxyMachineRequest` refuses an unknown or unreachable
// destination on its own, so a hub-local fallback is never taken; `req`/`res`/`url` and its query
// params pass through untouched, and the routing field itself is stripped by the proxy.
const GITHUB_MACHINE_ROUTES = [
  ['GET', /^\/api\/memda\/github\/accounts$/, 'GET /api/memda/github/accounts'],
  ['GET', /^\/api\/memda\/github\/flows\/[^/]+$/, 'GET /api/memda/github/flows/:id'],
  ['POST', /^\/api\/memda\/github\/accounts\/adopt$/, 'POST /api/memda/github/accounts/adopt'],
  ['POST', /^\/api\/memda\/github\/accounts\/connect$/, 'POST /api/memda/github/accounts/connect'],
  ['POST', /^\/api\/memda\/github\/flows\/[^/]+\/cancel$/, 'POST /api/memda/github/flows/:id/cancel'],
  ['POST', /^\/api\/memda\/github\/accounts\/[^/]+\/reconnect$/, 'POST /api/memda/github/accounts/:id/reconnect'],
  ['POST', /^\/api\/memda\/github\/bindings$/, 'POST /api/memda/github/bindings'],
  ['POST', /^\/api\/memda\/github\/accounts\/[^/]+\/check$/, 'POST /api/memda/github/accounts/:id/check'],
  ['POST', /^\/api\/memda\/github\/accounts\/[^/]+\/disconnect$/, 'POST /api/memda/github/accounts/:id/disconnect'],
];

/** Route one GitHub request to the named machine, or return false so the local proxy answers it. */
function githubMachineRouted(req, res, url) {
  if (!url || typeof url.pathname !== 'string' || !url.pathname.startsWith('/api/memda/github/')) return false;
  if (!isMachineRouted(req, url)) return false;
  const entry = GITHUB_MACHINE_ROUTES.find(([method, pattern]) => req.method === method && pattern.test(url.pathname));
  if (!entry) return false;
  return machineRouted(entry[2], handleProxy)(req, res, url);
}

function handleMemdaPrefix(req, res, url) {
  if (/^\/api\/memda\/canonical-materialization\/(audit|metrics)$/.test(url.pathname)) {
    return _deps.handleMemdaCanonicalRolloutApi(req, res, url);
  }
  let match = /^\/api\/memda\/conversations\/([^/]+)\/fork$/.exec(url.pathname);
  if (match && req.method === 'POST') {
    return _deps.handleMemdaConversationForkApi(req, res, decodeURIComponent(match[1]));
  }
  match = /^\/api\/memda\/conversations\/([^/]+)\/prompts\/([^/]+)\/purge-intents$/.exec(url.pathname);
  if (match && req.method === 'POST') {
    return _deps.handleMemdaPromptPurgePreflightApi(
      req, res, decodeURIComponent(match[1]), decodeURIComponent(match[2]),
    );
  }
  match = /^\/api\/memda\/conversations\/([^/]+)\/prompts\/([^/]+)\/purge-readiness$/.exec(url.pathname);
  if (match && req.method === 'GET') {
    return _deps.handleMemdaPromptPurgeReadinessApi(
      req, res, decodeURIComponent(match[1]), decodeURIComponent(match[2]),
    );
  }
  match = /^\/api\/memda\/conversations\/([^/]+)\/prompts\/([^/]+)$/.exec(url.pathname);
  if (match && req.method === 'DELETE') {
    return _deps.handleMemdaPromptPurgeDeleteApi(
      req, res, decodeURIComponent(match[1]), decodeURIComponent(match[2]),
    );
  }
  match = /^\/api\/memda\/conversations\/([^/]+)\/items\/(delete|erase|restore)$/.exec(url.pathname);
  if (match && req.method === 'POST') {
    return _deps.handleObsoleteMemdaPromptDeleteApi(req, res);
  }
  const githubRouted = githubMachineRouted(req, res, url);
  if (githubRouted !== false) return githubRouted;
  return handleProxy(req, res);
}

function register() {
  registerApiRoutes('memda-bridge', [
    {
      method: 'GET',
      path: '/api/memda/conversations/orphans',
      handler: (req, res) => _deps.handleMemdaOrphansApi(req, res),
    },
    { method: 'GET', path: '/api/memda/history-repair/metrics', handler: handleHistoryRepairMetrics },
    { method: 'GET', path: '/api/storage/conversation-migration/status', handler: handleConversationMigrationStatus },
    { method: '*', path: '/api/memda/prompt-purge/legacy-migration', handler: handleLegacyMigration },
    {
      method: 'POST',
      path: '/api/memda/prompt-purge/legacy-migration-intents',
      handler: (req, res) => _deps.handleLegacyPromptPurgeMigrationApi(req, res, 'preflight'),
    },
    { method: '*', path: '/mcp', handler: handleProxy },
    { method: '*', prefix: '/api/memda/', handler: handleMemdaPrefix },
    { method: '*', prefix: '/api/models', handler: handleProxy },
  ]);
}

module.exports = {
  configure,
  handleHistoryRepairMetrics,
  handleConversationMigrationStatus,
  handleLegacyMigration,
  handleProxy,
  handleMemdaPrefix,
  register,
};
