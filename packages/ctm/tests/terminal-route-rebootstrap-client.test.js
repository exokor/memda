'use strict';

// The client handler for the server's terminal-route-rebootstrap frame re-runs the existing
// gated _requestTerminalBootstrap path, and only for a known, non-pending session.
const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const html = readDashboardClientSource(root);
const fnSource = extractFunctionSource(html, '_handleTerminalRouteRebootstrap', {
  kind: 'function', sourcePath: path.join(root, 'public', 'index.html'),
}).text;

function harness(sessions) {
  const calls = [];
  const context = {
    String, Date,
    state: { sessions: new Map(Object.entries(sessions)) },
    _requestTerminalBootstrap(s, id) { calls.push(id); return true; },
  };
  vm.createContext(context);
  vm.runInContext(`${fnSource}\nthis.fn = _handleTerminalRouteRebootstrap;`, context);
  return { calls, fn: context.fn };
}

test('known session with a terminal and no pending bootstrap triggers exactly one request', () => {
  const s = { term: {}, _terminalBootstrapPending: false };
  const h = harness({ a: s });
  assert.equal(h.fn({ type: 'terminal-route-rebootstrap', id: 'a', attempt: 1 }), true);
  assert.deepEqual(h.calls, ['a']);
  assert.ok(s._terminalRouteRebootstrapAt > 0);
  assert.equal(s._needsAuthoritativeSnapshot, true);
});

test('unknown session, missing term, or pending bootstrap never requests', () => {
  const h = harness({ a: { term: {}, _terminalBootstrapPending: true }, b: { term: null } });
  assert.equal(h.fn({ id: 'zzz' }), false);
  assert.equal(h.fn({ id: 'a' }), false);
  assert.equal(h.fn({ id: 'b' }), false);
  assert.equal(h.fn(null), false);
  assert.deepEqual(h.calls, []);
});
