'use strict';

// Second extraction slice out of server.js's monolithic handleApi: owns the services/ops/
// instance-sync route cluster. Every route below is a DISPATCH-ONLY mapping
// (mirrored from lib/ws/lifecycle.js's 'kill' case): each handler is already a
// top-level `function`/`async function` declaration in server.js that
// legitimately reaches deep into server.js internals (dbModule, memdaSupervisor,
// instance/sync state, etc.) — the handler body stays put, only the route
// registration/dispatch wiring moves here.
// configure(deps) is called once server.js has finished loading (see
// server.js's wiring comment near worktreesApi.configure() for why that
// call happens late, after every referenced top-level function/const is
// initialized).
//
// apiRestartCtm (`/api/restart/ctm`) is deliberately NOT moved — huge
// process-shutdown dep surface, so it is left for a later slice.

const { registerApiRoutes } = require('../api-router');
// The "restart when idle" intent's
// HTTP surface. Its handlers are self-contained (no server.js wiring): they own the detached launch
// and read port/dataDir from the process env, exactly as lib/fleet-update.js#scheduleFleetIdleRestart
// does.
const restartIntentApi = require('./restart-intent');
// `?include_db=1` VACUUMs a redacted snapshot into os.tmpdir() on
// every request; two concurrent exports for the same query must run ONE VACUUM. `reuseMs: 0` — the
// pack is a live snapshot, so only in-flight sharing applies, never a post-settle replay.
const { coalescedGet } = require('../setup-probe-coalesce');

let _deps = null;

function configure({
  apiServicesStatus,
  apiInstanceManifest,
  apiInstanceSyncStatus,
  apiInstanceSourceLedger,
  apiInstanceHostedReadiness,
  apiInstanceWorkspaceBindings,
  apiInstanceLocalEdgeStatus,
  apiInstanceSecurityStatus,
  apiInstanceDeploymentPlan,
  apiTerminalRemoteUx,
  apiInstanceUpdateGate,
  apiInstanceMigrateExport,
  apiInstanceMigrateImport,
  apiInstanceSessionExportPack,
  apiInstanceSessionImportPack,
  apiSyncOutbox,
  apiSyncOutboxAck,
  apiSyncApply,
  apiSyncPurge,
  apiSyncResync,
  apiSyncHandoff,
  apiCapabilities,
  apiCapabilitiesOpenFda,
  apiPermissions,
  apiPermissionsOpen,
  apiPermissionsReveal,
  apiPermissionsRequest,
  apiAppVersion,
  memdaSupervisor,
} = {}) {
  _deps = {
    apiServicesStatus,
    apiInstanceManifest,
    apiInstanceSyncStatus,
    apiInstanceSourceLedger,
    apiInstanceHostedReadiness,
    apiInstanceWorkspaceBindings,
    apiInstanceLocalEdgeStatus,
    apiInstanceSecurityStatus,
    apiInstanceDeploymentPlan,
    apiTerminalRemoteUx,
    apiInstanceUpdateGate,
    apiInstanceMigrateExport,
    apiInstanceMigrateImport,
    apiInstanceSessionExportPack,
    apiInstanceSessionImportPack,
    apiSyncOutbox,
    apiSyncOutboxAck,
    apiSyncApply,
    apiSyncPurge,
    apiSyncResync,
    apiSyncHandoff,
    apiCapabilities,
    apiCapabilitiesOpenFda,
    apiPermissions,
    apiPermissionsOpen,
    apiPermissionsReveal,
    apiPermissionsRequest,
    apiAppVersion,
    memdaSupervisor,
  };
}

// Every handler below is a thin closure over _deps, not a direct function
// reference captured at register() time — register() runs once at boot
// under normal server.js wiring (configure() first, then register()), but
// tools/generate-route-golden.js's table scan requires each lib/api/*.js
// module and calls register() WITHOUT calling configure() first (it only
// needs the route specs, not working handlers), so grabbing e.g.
// `_deps.apiServicesStatus` at register() time would throw on a null
// `_deps`. The closures defer that lookup to actual dispatch time.
function register() {
  registerApiRoutes('services', [
    { method: 'GET', path: '/api/services/status', handler: (req, res) => _deps.apiServicesStatus(req, res) },
    { method: 'GET', path: '/api/instance/manifest', handler: (req, res) => _deps.apiInstanceManifest(req, res) },
    { method: 'GET', path: '/api/instance/sync-status', handler: (req, res) => _deps.apiInstanceSyncStatus(req, res) },
    { method: 'GET', path: '/api/instance/source-ledger', handler: (req, res) => _deps.apiInstanceSourceLedger(req, res) },
    { method: 'GET', path: '/api/instance/hosted-readiness', handler: (req, res) => _deps.apiInstanceHostedReadiness(req, res) },
    { method: 'GET', path: '/api/instance/workspace-bindings', handler: (req, res) => _deps.apiInstanceWorkspaceBindings(req, res) },
    { method: 'GET', path: '/api/instance/local-edge/status', handler: (req, res) => _deps.apiInstanceLocalEdgeStatus(req, res) },
    { method: 'GET', path: '/api/instance/security-status', handler: (req, res) => _deps.apiInstanceSecurityStatus(req, res) },
    { method: 'GET', path: '/api/instance/deployment-plan', handler: (req, res) => _deps.apiInstanceDeploymentPlan(req, res) },
    { method: 'GET', path: '/api/terminal/remote-ux', handler: (req, res) => _deps.apiTerminalRemoteUx(req, res) },
    { method: 'GET', path: '/api/instance/update-gate', handler: (req, res) => _deps.apiInstanceUpdateGate(req, res) },
    // The durable "restart when idle" intent. GET reads it, POST creates/replaces it and
    // launches the detached helper, DELETE cancels a pending one, and `/expired` raises the ONE owner
    // notice the helper sends on `busy_timeout`.
    { method: 'GET', path: '/api/restart/intent', handler: (req, res, url) => restartIntentApi.handleGet(req, res, url) },
    { method: 'POST', path: '/api/restart/intent', handler: (req, res, url) => restartIntentApi.handlePost(req, res, url) },
    { method: 'DELETE', path: '/api/restart/intent', handler: (req, res, url) => restartIntentApi.handleDelete(req, res, url) },
    { method: 'POST', path: '/api/restart/intent/expired', handler: (req, res, url) => restartIntentApi.handleExpired(req, res, url) },
    { method: 'GET', path: '/api/instance/migrate/export', handler: coalescedGet('instance-migrate-export', (req, res) => _deps.apiInstanceMigrateExport(req, res), { reuseMs: 0 }) },
    { method: 'POST', path: '/api/instance/migrate/import', handler: (req, res) => _deps.apiInstanceMigrateImport(req, res) },
    {
      method: 'GET',
      regex: /^\/api\/instance\/sessions\/([^/]+)\/export-pack$/,
      handler: (req, res, url, params) => _deps.apiInstanceSessionExportPack(req, res, decodeURIComponent(params['1'] || '')),
    },
    { method: 'POST', path: '/api/instance/sessions/import-pack', handler: (req, res) => _deps.apiInstanceSessionImportPack(req, res) },
    { method: 'GET', path: '/api/sync/outbox', handler: (req, res) => _deps.apiSyncOutbox(req, res) },
    // Same handler as GET /api/instance/manifest above — server.js's legacy
    // chain dispatched both literals to apiInstanceManifest verbatim.
    { method: 'GET', path: '/api/sync/manifest', handler: (req, res) => _deps.apiInstanceManifest(req, res) },
    { method: 'POST', path: '/api/sync/outbox/ack', handler: (req, res) => _deps.apiSyncOutboxAck(req, res) },
    { method: 'POST', path: '/api/sync/apply', handler: (req, res) => _deps.apiSyncApply(req, res) },
    { method: 'POST', path: '/api/sync/purge', handler: (req, res) => _deps.apiSyncPurge(req, res) },
    { method: 'POST', path: '/api/sync/resync', handler: (req, res) => _deps.apiSyncResync(req, res) },
    {
      method: 'POST',
      regex: /^\/api\/sync\/handoff\/([^/]+)\/(offer|accept|cancel)$/,
      handler: (req, res, url, params) => _deps.apiSyncHandoff(req, res, decodeURIComponent(params['1'] || ''), params['2']),
    },
    { method: 'GET', path: '/api/capabilities', handler: (req, res) => _deps.apiCapabilities(req, res) },
    { method: 'POST', path: '/api/capabilities/open-fda', handler: (req, res) => _deps.apiCapabilitiesOpenFda(req, res) },
    // The permission state surface. GET is an exact route (wins over lib/api/permissions.js's
    // `/api/` prefix catch-all, which only ever ROUTE_DECLINES a non-resolution path anyway).
    { method: 'GET', path: '/api/permissions', handler: (req, res) => _deps.apiPermissions(req, res) },
    { method: 'POST', regex: /^\/api\/permissions\/([^/]+)\/open$/, handler: (req, res, url, params) => _deps.apiPermissionsOpen(req, res, decodeURIComponent(params['1'] || '')) },
    { method: 'POST', regex: /^\/api\/permissions\/([^/]+)\/reveal$/, handler: (req, res, url, params) => _deps.apiPermissionsReveal(req, res, decodeURIComponent(params['1'] || '')) },
    { method: 'POST', regex: /^\/api\/permissions\/([^/]+)\/request$/, handler: (req, res, url, params) => _deps.apiPermissionsRequest(req, res, decodeURIComponent(params['1'] || '')) },
    { method: 'GET', path: '/api/app/version', handler: (req, res) => _deps.apiAppVersion(req, res) },
    { method: 'POST', path: '/api/stop/memda', handler: (req, res) => _deps.memdaSupervisor.apiStop(req, res) },
    { method: 'POST', path: '/api/start/memda', handler: (req, res) => _deps.memdaSupervisor.apiStart(req, res) },
  ]);
}

module.exports = { configure, register };
