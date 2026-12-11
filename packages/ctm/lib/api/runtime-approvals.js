'use strict';

// Extraction slice: sibling of lib/api/setup-network.js — same ROUTE_DECLINED seam, applied to
// the other cluster group 3 deliberately skipped. server.js's legacy chain
// gated entry to handleRuntimeApprovalsApi with a single OR condition, then
// did `if (await handleRuntimeApprovalsApi(...) !== false) return;`. Each
// route below wraps that same call and returns ROUTE_DECLINED exactly where
// the legacy `!== false` check would have fallen through. handleRuntime
// ApprovalsApi is NOT moved — it stays a top-level `async function` in
// server.js and is injected via configure().
//
// The `/api/runtime/approvals/:id/resolve` route used `.test()` against a
// regex in the legacy OR-gate (not `.match()`), so bin/generate-route-
// golden.js's chain scanner — which only recognizes the `.match()` idiom —
// never counted it; it was always chain-invisible. Registering it here adds
// a spec to lib/api-router.js's table that has no corresponding golden chain
// entry, which is expected to flip the union-parity test red until the
// golden is intentionally regenerated (not part of this change).
//
// None of these path specs carry a method filter here — the legacy OR-gate
// didn't filter by method either (method enforcement happens INSIDE
// handleRuntimeApprovalsApi, per sub-path); registering with method: '*'
// preserves that exactly.

const { registerApiRoutes, ROUTE_DECLINED } = require('../api-router');

let _deps = null;

function configure({ handleRuntimeApprovalsApi } = {}) {
  _deps = { handleRuntimeApprovalsApi };
}

async function _dispatch(req, res, url) {
  const result = await _deps.handleRuntimeApprovalsApi(req, res, url);
  return result === false ? ROUTE_DECLINED : result;
}

function register() {
  registerApiRoutes('runtime-approvals', [
    { method: '*', path: '/api/runtime/approvals', handler: _dispatch },
    { method: '*', path: '/api/runtime/registry', handler: _dispatch },
    { method: '*', path: '/api/runtime/context', handler: _dispatch },
    { method: '*', path: '/api/runtime/lineage', handler: _dispatch },
    { method: '*', path: '/api/runtime/dev/approvals', handler: _dispatch },
    { method: '*', path: '/api/runtime/dev/events', handler: _dispatch },
    { method: '*', regex: /^\/api\/runtime\/approvals\/([^/]+)\/resolve$/, handler: _dispatch },
  ]);
}

module.exports = { configure, register };
