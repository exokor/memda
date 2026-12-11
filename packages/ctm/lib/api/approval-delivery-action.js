'use strict';

// POST /api/approvals/:approvalId/
// action — the delivery_blocked chip's three actions (approve_now/retry/
// pause_auto). Same thin ROUTE_DECLINED-seam wrapper as its sibling
// lib/api/runtime-approvals.js; the handler itself
// (handleApprovalDeliveryActionApi) stays a top-level async function in
// server.js (same TDZ-safe placement convention).

const { registerApiRoutes, ROUTE_DECLINED } = require('../api-router');

let _deps = null;

function configure({ handleApprovalDeliveryActionApi } = {}) {
  _deps = { handleApprovalDeliveryActionApi };
}

async function _dispatch(req, res, url) {
  const result = await _deps.handleApprovalDeliveryActionApi(req, res, url);
  return result === false ? ROUTE_DECLINED : result;
}

function register() {
  registerApiRoutes('approval-delivery-action', [
    { method: 'POST', regex: /^\/api\/approvals\/([^/]+)\/action$/, handler: _dispatch },
  ]);
}

module.exports = { configure, register };
