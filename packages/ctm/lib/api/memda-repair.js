'use strict';

// A
// small NEW module for the Memda self-healing repair cluster -- GET
// /api/memda/repair/status, POST /api/memda/repair/start, POST
// /api/memda/repair/dismiss. DISPATCH-ONLY in spirit (each just calls a
// method on the stable `memdaRepair` manager singleton, never reassigned in
// server.js), but the promise `.then()/.catch()` response-shaping was never
// given its own top-level function name in server.js, so the three bodies
// move here VERBATIM (same "no name to keep, but does reach server.js
// internals" precedent as lib/api/sessions.js's
// handleSessionsIntegrity/handleSessionsIntegrityFix).

const { registerApiRoutes } = require('../api-router');

let _deps = null;

function configure({ memdaRepair } = {}) {
  _deps = { memdaRepair };
}

function handleRepairStatus(req, res) {
  return _deps.memdaRepair.getIncidentFresh().then((incident) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ incident }));
  }).catch((err) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      incident: _deps.memdaRepair.getIncident(),
      revalidation_error: err.message || String(err),
    }));
  });
}

function handleRepairStart(req, res) {
  return _deps.memdaRepair.startRepair().then((result) => {
    res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  }).catch((err) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'repair_start_failed', message: err.message }));
  });
}

function handleRepairDismiss(req, res) {
  const result = _deps.memdaRepair.dismiss();
  res.writeHead(result.ok ? 200 : 409, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(result));
}

function register() {
  registerApiRoutes('memda-repair', [
    { method: 'GET', path: '/api/memda/repair/status', handler: (req, res) => handleRepairStatus(req, res) },
    { method: 'POST', path: '/api/memda/repair/start', handler: (req, res) => handleRepairStart(req, res) },
    { method: 'POST', path: '/api/memda/repair/dismiss', handler: (req, res) => handleRepairDismiss(req, res) },
  ]);
}

module.exports = { configure, register };
