'use strict';

const { registerApiRoutes } = require('../api-router');
const { createSessionCleanup } = require('../session-cleanup');
const { machineRouted } = require('../remote-machine-proxy');

const LIMIT_BYTES = 64 * 1024;
const PREVIEW_PATH = '/api/sessions/cleanup/preview';
const CLOSE_PATH = '/api/sessions/cleanup/close';
const FACTORY_KEYS = ['listSessions', 'getSession', 'viewFor', 'verdictFor', 'closeSession', 'now', 'recoveryAdmission', 'presentationFor'];

const ERROR_MESSAGES = {
  invalid_request: 'Invalid cleanup request',
  invalid_json: 'Request body must be valid JSON',
  request_body_too_large: 'Request body is too large',
  owner_recovery_pending: 'Owner recovery is pending',
  cleanup_failed: 'Cleanup request failed',
  service_unavailable: 'Cleanup service is unavailable',
};

let deps = null;
let service = null;

function configure(injected) {
  deps = injected || {};
  const factoryDeps = {};
  for (const key of FACTORY_KEYS) {
    if (typeof deps[key] === 'function') factoryDeps[key] = deps[key];
  }
  service = createSessionCleanup(factoryDeps);
  return module.exports;
}

function sendError(res, status, code) {
  if (!deps || typeof deps.sendJsonResponse !== 'function') return;
  const message = ERROR_MESSAGES[code] || ERROR_MESSAGES.cleanup_failed;
  deps.sendJsonResponse(res, status, { error: code, message });
}

async function readBody(req) {
  if (!deps || typeof deps.readJsonRequestBody !== 'function') {
    const missing = new Error('readJsonRequestBody is not configured');
    missing.code = 'service_unavailable';
    missing.status = 503;
    throw missing;
  }
  // No normalization here: a JSON null body must reach the service as null so the
  // strict body validator rejects it with 400 instead of it becoming an object.
  return deps.readJsonRequestBody(req, { limitBytes: LIMIT_BYTES });
}

function safeCode(code, fallback) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_MESSAGES, code) ? code : fallback;
}

async function run(req, res, invoke) {
  if (!service) {
    sendError(res, 503, 'service_unavailable');
    return;
  }
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    // readJsonRequestBody signals an oversized body with an Error whose MESSAGE is
    // the literal 'request_body_too_large' and carries no code. Our own
    // not-configured error is recognised by its fixed literal code. Any other
    // failure is an unparseable body: 400/invalid_json. An untrusted error.code is
    // never reflected to the client.
    if (error && error.code === 'service_unavailable') {
      sendError(res, 503, 'service_unavailable');
    } else if (error && error.message === 'request_body_too_large') {
      sendError(res, 413, 'request_body_too_large');
    } else {
      sendError(res, 400, 'invalid_json');
    }
    return;
  }
  try {
    const result = await invoke(body);
    if (typeof deps.sendJsonResponse === 'function') deps.sendJsonResponse(res, 200, result);
  } catch (error) {
    // The service attaches .status/.code; only codes in the fixed ERROR_MESSAGES
    // allowlist reach the client, and no stack trace ever does.
    const status = error && Number.isInteger(error.status) && error.status >= 400 ? error.status : 503;
    sendError(res, status, safeCode(error && error.code, 'cleanup_failed'));
  }
}

function routeDescriptors() {
  return [
    {
      method: 'POST',
      path: PREVIEW_PATH,
      handler: machineRouted('POST ' + PREVIEW_PATH, (req, res) => run(req, res, (body) => service.preview(body))),
    },
    {
      method: 'POST',
      path: CLOSE_PATH,
      handler: machineRouted('POST ' + CLOSE_PATH, (req, res) => run(req, res, (body) => service.close(body))),
    },
  ];
}

function register() {
  registerApiRoutes('session-cleanup', routeDescriptors());
  return module.exports;
}

module.exports = { configure, register, routes: routeDescriptors };
