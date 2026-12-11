'use strict';

// The CTM
// local plugin inventory read.
//
//   GET /api/plugins/inventory -> 200 { ok: true, ctm: Inventory, memda: Inventory | null }
//
// It serves the SAME value `machine.state` embeds (`lib/plugin-parity/report.js`), so a browser on
// this box and a peer reading the op can never disagree about what this box loaded. The record set
// carries no `path` — the shared inventory deletes it. The auth row (`read`, never) already
// exists in `lib/auth-rules/init/03.js`; this module owns only the handler.
//
// The collector is injected by `server/init/09.js` (or left to its production default), so a test
// can drive the route with no network and no real config. `sendJsonResponse` is injected the way the
// neighbouring `lib/api/*.js` modules take it.

const { registerApiRoutes } = require('../api-router');
const { collectLocalPluginReport } = require('../plugin-parity/report');

let _deps = null;

function _defaultDeps() {
  return {
    collectReport: collectLocalPluginReport,
    sendJsonResponse: null,
  };
}

_deps = _defaultDeps();

function configure(deps = {}) {
  _deps = { ..._defaultDeps(), ...deps };
}

function _resetForTests() {
  _deps = _defaultDeps();
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return undefined;
}

/** GET /api/plugins/inventory — this box's own plugin report, in the route shape. */
async function handlePluginInventory(req, res) {
  const report = await _deps.collectReport({});
  const plugins = report && report.plugins ? report.plugins : {};
  _send(res, 200, {
    ok: true,
    ctm: plugins.ctm === undefined ? null : plugins.ctm,
    memda: plugins.memda === undefined ? null : plugins.memda,
  });
}

function register() {
  registerApiRoutes('plugin-inventory', [
    { method: 'GET', path: '/api/plugins/inventory', handler: (req, res) => handlePluginInventory(req, res) },
  ]);
}

module.exports = {
  configure,
  register,
  handlePluginInventory,
  _resetForTests,
};
