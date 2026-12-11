'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

// The three new lib/api/*.js route-cluster
// modules (setup, diagnostics, misc-ops) must be require()-able standalone with
// stubbed deps and route through the real lib/api-router.js dispatcher. This
// file does NOT require server.js, so the shared ApiRouter singleton starts
// empty — each test's configure()+register() are the only routes present.

const setupApi = require('../lib/api/setup');
const diagnosticsApi = require('../lib/api/diagnostics');
const miscOpsApi = require('../lib/api/misc-ops');
const { dispatchApi, listRegisteredRoutes } = require('../lib/api-router');

function stubAndRegister(mod, fnames) {
  const stubs = {};
  const calls = [];
  for (const name of fnames) {
    stubs[name] = async (req, res, url) => { calls.push(name); return { ok: true, name }; };
  }
  mod.configure(stubs);
  mod.register();
  return calls;
}

test('setup.js registers its full route cluster and dispatches to configured handlers', async () => {
  const calls = stubAndRegister(setupApi, ['apiSetupStatus', 'apiSetupSave']);
  const rows = listRegisteredRoutes().filter((r) => r.group === 'setup');
  assert.ok(rows.length >= 20, `expected the full setup cluster (~23 routes), got ${rows.length}`);

  const dispatched = await dispatchApi({ method: 'GET' }, {}, new URL('http://localhost/api/setup/status'));
  assert.equal(dispatched, true);
  assert.deepEqual(calls, ['apiSetupStatus']);

  // (model-management): the task-default route is gone; PUT /api/models/defaults is the one write route.
  assert.equal(await dispatchApi({ method: 'GET' }, {}, new URL('http://localhost/api/setup/task-default')), false);
  assert.equal(await dispatchApi({ method: 'POST' }, {}, new URL('http://localhost/api/setup/task-default')), false);
  assert.deepEqual(calls.slice(1), []);
});

test('diagnostics.js registers its full route cluster and dispatches to configured handlers', async () => {
  // apiDiagnosticsPerfSummary and apiDiagnosticsClientHealth moved VERBATIM into
  // this module, so their route entries call the module-local declarations instead of a
  // configured handler. The configured-handler dispatch probe therefore uses main-db-top (still
  // injected from server.js), and the two moved handlers are asserted as module exports.
  const calls = stubAndRegister(diagnosticsApi, ['apiDiagnosticsMainDbTop', 'apiDiagnosticsTerminalActivation']);
  const rows = listRegisteredRoutes().filter((r) => r.group === 'diagnostics');
  assert.ok(rows.length >= 25, `expected the full diagnostics cluster (~30 routes), got ${rows.length}`);
  assert.equal(typeof diagnosticsApi.apiDiagnosticsPerfSummary, 'function');
  assert.equal(typeof diagnosticsApi.apiDiagnosticsClientHealth, 'function');
  const dispatched = await dispatchApi({ method: 'GET' }, {}, new URL('http://localhost/api/diagnostics/main-db-top'));
  assert.equal(dispatched, true);
  assert.deepEqual(calls, ['apiDiagnosticsMainDbTop']);
});

test('misc-ops.js registers its route clusters (ctm/hooks/otel/workspaces) and dispatches by method', async () => {
  const calls = stubAndRegister(miscOpsApi, ['apiHooksGet', 'apiHooksPost', 'apiCtmVacuum']);
  const rows = listRegisteredRoutes().filter((r) => r.group === 'misc-ops');
  assert.ok(rows.length >= 10, `expected the full misc-ops cluster (~12 routes), got ${rows.length}`);
  await dispatchApi({ method: 'GET' }, {}, new URL('http://localhost/api/hooks'));
  await dispatchApi({ method: 'POST' }, {}, new URL('http://localhost/api/hooks'));
  assert.deepEqual(calls, ['apiHooksGet', 'apiHooksPost']);
});
