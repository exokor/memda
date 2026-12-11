'use strict';

// The read-only
// route that serves the CTM-only outcome facts.
//
//   GET /api/sessions/:id/outcome-facts
//   GET /api/workers/:id/outcome-facts     (the path Memda's ctm-context-client fetchWorkerOutcomeFacts calls)
//
// Same caller door as the worker-status route (lib/api/sessions.js#requireRuntimeBearer): a runtime
// bearer is required even for loopback auto-admin callers, because a session id is a claim, not
// authentication. Memda sends it on every CTM call (packages/agent/memory/ctm-context-client.js).
//
// The body is EXACTLY lib/worker-outcome-facts.js#computeWorkerOutcomeFacts's return value; an
// unknown worker is 404 { ok: false, error: 'worker_unknown' }. Every read is read-only: the
// handler only SELECTs (the facts module never writes).
//
// register() is called UNCONFIGURED by tools/generate-route-golden.js, so it must not touch deps.

const { registerApiRoutes } = require('../api-router');
const { resolveRuntimeGoalToken, equalToken } = require('../runtime-goal-api');
const { computeWorkerOutcomeFacts } = require('../worker-outcome-facts');

let _deps = null;

// Mirrors lib/worker-failure-classify.js's NEXT_STEPS.caller_unauthenticated wording (the same
// body the worker-status route answers with), kept local so this module needs no extra seam.
const CALLER_UNAUTHENTICATED_NEXT_STEP = 'This route needs the CTM runtime bearer; call it through the Memda MCP tools, not directly.';

function configure(deps = {}) {
  _deps = deps;
  return module.exports;
}

function sendJson(res, status, body) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
  return true;
}

function requireRuntimeBearer(req, res) {
  const bearer = String((req.headers && req.headers.authorization) || '').replace(/^Bearer\s+/i, '');
  if (!equalToken(bearer, resolveRuntimeGoalToken(process.env))) {
    sendJson(res, 401, { error: 'caller_unauthenticated', next_step: CALLER_UNAUTHENTICATED_NEXT_STEP });
    return false;
  }
  return true;
}

function handleOutcomeFacts(req, res, sessionId) {
  if (!requireRuntimeBearer(req, res)) return undefined;
  const dbModule = _deps && _deps.dbModule;
  let db = null;
  try {
    db = dbModule && typeof dbModule.dbFor === 'function' ? dbModule.dbFor('worker_sessions') : null;
  } catch {
    db = null; // expected: an unclassified/failed handle read is answered as an unknown worker below
  }
  const facts = computeWorkerOutcomeFacts({ db, ctmSessionId: sessionId });
  if (!facts || facts.ok === false) return sendJson(res, 404, { ok: false, error: 'worker_unknown' });
  return sendJson(res, 200, facts);
}

function register() {
  registerApiRoutes('outcome-facts', [
    {
      method: 'GET',
      regex: /^\/api\/sessions\/([^/]+)\/outcome-facts$/,
      handler: (req, res, url, params) => handleOutcomeFacts(req, res, decodeURIComponent(params['1'])),
    },
    // The same handler under the worker-addressed path the Memda client already calls.
    {
      method: 'GET',
      regex: /^\/api\/workers\/([^/]+)\/outcome-facts$/,
      handler: (req, res, url, params) => handleOutcomeFacts(req, res, decodeURIComponent(params['1'])),
    },
  ]);
}

module.exports = { configure, register };
