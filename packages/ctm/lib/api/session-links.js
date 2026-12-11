'use strict';

// The session-links READ surface.
//
//   GET /api/sessions/:id/links  ->  { links: [ {caller_ctm_session_id, target_ctm_session_id, kind,
//                                               via, machine_id, attribution, count, first_at,
//                                               last_at}, ... ] }
//
// Every row in which the session is the CALLER or the TARGET, newest first (`last_at` DESC), capped by
// lib/session-links.js#DEFAULT_LIMIT — the same read the ledger's own store exposes, so the route adds
// no query of its own and cannot drift from the store the WS path writes.
//
// Like lib/api/host-stats.js (and unlike the lib/api/*.js extraction slices) this is NEW surface added
// in this slice: the handler body lives here, so there is no legacy handleApi branch to delete and
// tests-integration/api-router-parity.test.js's no-dual-dispatch rule is satisfied by construction.
//
// Auth is NOT evaluated here: lib/auth-rules/init/02.js carries the row (GET, scope `read`, no
// mutation, loopbackOnly — the ledger is this machine's internal record of its own sessions), and a
// route with no rule is 403 auth_rule_missing by design, so the rule row and this registration land
// together.
//
// `register()` is called UNCONFIGURED by tools/generate-route-golden.js, so nothing here may resolve a
// dependency at registration time. The core handle is read lazily, per request.

const { registerApiRoutes } = require('../api-router');
const { readSessionLinks, DEFAULT_LIMIT } = require('../session-links');

const ROUTE_RE = /^\/api\/sessions\/([^/]+)\/links$/;

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
  return module.exports;
}

function sendJson(res, status, body) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, body);
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
  return true;
}

/**
 * The core handle `session_links` is classified on (lib/db-domain-tables.js), or null when it cannot
 * be resolved. A read on the flip-aware handle is the same access lib/api/outcome-facts.js takes for
 * its own core-domain read.
 *
 * The db module is INJECTED at boot (server/init/03.js passes `S.dbModule`) and deliberately NOT
 * reached by a `require('../../db')` here: tools/test-reach-lint.js counts every static require call
 * site as a graph edge, and lib/api/lane-probe.js:28-40 records the landing that had to give that
 * require up (one extra test file reached db.js's whole closure and pushed five hubs over the 25 %
 * ceiling). An unconfigured module answers `session_links_unavailable` rather than guessing a handle
 * — and `register()` still needs no configuration, which is what tools/generate-route-golden.js does.
 */
function coreHandle() {
  const dbModule = _deps && _deps.dbModule;
  if (!dbModule || typeof dbModule.dbFor !== 'function') return null;
  try {
    return dbModule.dbFor('session_links') || null;
  } catch {
    /* expected: an unclassified/failed handle read is answered as `session_links_unavailable` below,
       never as an empty ledger (an empty list would be a confident lie) */
    return null;
  }
}

function handleSessionLinks(req, res, sessionId) {
  const id = String(sessionId || '');
  if (!id) return sendJson(res, 400, { error: 'session_id_required' });
  const db = coreHandle();
  if (!db) return sendJson(res, 503, { error: 'session_links_unavailable' });
  try {
    return sendJson(res, 200, { links: readSessionLinks(db, id) });
  } catch {
    /* REPORT: a statement fault is a real store failure; an empty list would hide it */
    console.warn('[session-links] GET /api/sessions/:id/links read failed');
    return sendJson(res, 500, { error: 'session_links_read_failed' });
  }
}

function register() {
  registerApiRoutes('session-links', [
    {
      method: 'GET',
      regex: ROUTE_RE,
      handler: (req, res, url, params) => handleSessionLinks(req, res, decodeURIComponent(params['1'])),
    },
  ]);
}

module.exports = { configure, register, handleSessionLinks, ROUTE_RE, DEFAULT_LIMIT };
