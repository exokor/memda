'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
const { createSessionGeometryRuntime } = require('../public/js/session-geometry-runtime');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function functionSource(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing ${name}`);
  const brace = html.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < html.length; i += 1) {
    if (html[i] === '{') depth += 1;
    else if (html[i] === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

function contextFor(state) {
  const context = vm.createContext({
    state,
    _sessionGeometryRuntimeFor: session => session._sessionGeometryRuntime,
  });
  vm.runInContext([
    functionSource('_voidConnectionScopedBeliefs'),
    'this.voidBeliefs = _voidConnectionScopedBeliefs;',
  ].join('\n'), context);
  return context;
}

test('source contract: onclose resets neutral geometry before the view-declaration dedupe key', () => {
  const onclose = html.indexOf('ws.onclose = (closeEvent) => {');
  const reset = html.indexOf("_voidConnectionScopedBeliefs('socket-closed')", onclose);
  // `_subscribedSessionIds` is retired -- `_declareView` is
  // the one writer of `_lastDeclaredView` now, so onclose only resets the dedupe key that forces
  // the next `_declareView` call to re-send and refresh it.
  const clear = html.indexOf('_lastDeclaredViewKey = null', onclose);
  assert.ok(onclose >= 0 && reset > onclose && clear > reset);
  assert.doesNotMatch(functionSource('_voidConnectionScopedBeliefs'), /GeometryLeaseBelief|ClaimDispositionV2/);
});

test('socket close clears the neutral measurement, pending work, and correction fence', () => {
  const runtime = createSessionGeometryRuntime({ socketGeneration: 7 });
  runtime.setMeasurement({ cols: 80, rows: 24, socketGeneration: 7 });
  runtime.setPending(true);
  runtime.setQueued(true);
  runtime.setCorrectionFence(7);
  const invalidations = [];
  const session = { _sessionGeometryRuntime: runtime, _terminalMeasurementLedger: { invalidate: () => invalidations.push(true) } };
  const context = contextFor({ sessions: new Map([['s1', session]]) });
  context.voidBeliefs('socket-closed');
  const snapshot = runtime.snapshot();
  assert.equal(snapshot.measurement, null);
  assert.equal(snapshot.pending, false);
  assert.equal(snapshot.queued, false);
  assert.equal(snapshot.correctionFence, 0);
  assert.equal(invalidations.length, 1);
});
