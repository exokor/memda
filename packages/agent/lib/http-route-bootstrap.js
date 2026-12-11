'use strict';

// Cheap in-process signal for /healthz's readiness.mcp — true
// once mcp-server's handleMcp has been required and resolved to a function
// with no init error, false otherwise. Set once, at boot, by
// bootstrapHttpRouteHandlers below; read (never fetched-over-HTTP) by the
// healthz handler.
let _mcpHandlerReady = false;

function isMcpHandlerReady() {
  return _mcpHandlerReady;
}

function bootstrapHttpRouteHandlers(options = {}) {
  let handleMcp;
  try {
    ({ handleMcp } = require('../mcp-server'));
    _mcpHandlerReady = typeof handleMcp === 'function';
  } catch (err) {
    // Preserve earlier behavior: a fatal require/init error here still
    // propagates and crashes boot (the daemon can't serve /mcp without it).
    // The flag stays false so a caller that somehow survives past this
    // (e.g. a future refactor that catches here) reports it honestly.
    _mcpHandlerReady = false;
    throw err;
  }
  const { requestRuntimeWorker } = require('./runtime-worker-pool');
  const { getForegroundContract } = require('./foreground-contract');
  const { createRequestTerminalizer } = require('./http-request-terminalizer');
  const { getIncidentLog } = require('./incident-log');
  const { proxyModelAdminApi: runModelAdminProxy } = require('./model-admin-proxy');
  const modelAdminBrainService = options.modelAdminBrainService || require('./brain-service');

  const foregroundContract = getForegroundContract();
  const incidentLog = getIncidentLog();
  const dispatchRequest = createRequestTerminalizer({
    foregroundContract,
    recordIncident(event) { incidentLog.recordDeduplicated(event); },
  });
  const proxyModelAdminApi = (req, res, url) => runModelAdminProxy(req, res, url, {
    brainService: modelAdminBrainService,
    requestModelAdminRemote: (payload, opts) => requestRuntimeWorker('modelAdmin.remoteRequest', payload, {
      heavy: false, poolName: 'maintenance', criticality: 'interactive', ...opts,
    }),
  });

  return Object.freeze({
    dispatchRequest,
    foregroundContract,
    handleMcp,
    proxyModelAdminApi,
    requestRuntimeWorker,
  });
}

module.exports = { bootstrapHttpRouteHandlers, isMcpHandlerReady };
