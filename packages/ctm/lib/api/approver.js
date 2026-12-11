'use strict';

// A small NEW module for the auto-approver debug cluster -- GET
// /api/approver/debug/:id and GET /api/approver/status. Neither had a
// top-level function name in server.js (each was a bare inline body reading
// the approverDebugRings/autoApprovalBuffers Maps), so both move here
// VERBATIM. All four deps (_approverState, approverDebugRings,
// autoApprovalBuffers, dbModule) are stable module-level consts in
// server.js -- none are ever reassigned -- so passing them through
// configure() is safe even though the Maps' contents change per-request.

const { registerApiRoutes } = require('../api-router');

let _deps = null;

function configure({ approverDebugRings, autoApprovalBuffers, _approverState, dbModule } = {}) {
  _deps = { approverDebugRings, autoApprovalBuffers, _approverState, dbModule };
}

// Verbatim move of the legacy GET /api/approver/debug/:id inline body.
function handleApproverDebug(req, res, sessionId) {
  const ring = _deps.approverDebugRings.get(sessionId) || [];
  const buf = _deps.autoApprovalBuffers.get(sessionId);
  const status = buf ? {
    state: _deps._approverState(buf),
    pendingBytes: buf.pending.length,
    cooldownRemaining: Math.max(0, buf.cooldown - Date.now()),
    manualReview: buf.manualReview ? {
      label: buf.manualReview.label || '',
      decidedBy: buf.manualReview.decidedBy || '',
      ageMs: Math.max(0, Date.now() - (buf.manualReview.ts || Date.now())),
    } : null,
  } : null;
  let observations = [];
  try {
    observations = typeof _deps.dbModule.listApprovalObservations === 'function'
      ? _deps.dbModule.listApprovalObservations({ sessionId, limit: 25 })
      : [];
  } catch (e) {
    observations = [{ error: e.message }];
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ sessionId, status, snapshots: ring, observations }));
}

// Verbatim move of the legacy GET /api/approver/status inline body.
function handleApproverStatus(req, res) {
  const statuses = {};
  for (const [sid, buf] of _deps.autoApprovalBuffers) {
    statuses[sid] = {
      state: _deps._approverState(buf),
      pendingBytes: buf.pending.length,
      snapshotCount: (_deps.approverDebugRings.get(sid) || []).length,
      manualReview: !!buf.manualReview,
    };
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ sessions: statuses }));
}

function register() {
  registerApiRoutes('approver', [
    {
      method: 'GET',
      prefix: '/api/approver/debug/',
      handler: (req, res, url) => handleApproverDebug(req, res, url.pathname.split('/').pop()),
    },
    { method: 'GET', path: '/api/approver/status', handler: (req, res) => handleApproverStatus(req, res) },
  ]);
}

module.exports = { configure, register };
