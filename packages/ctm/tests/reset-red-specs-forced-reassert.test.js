'use strict';

// _sendTerminalResizeIfChanged (public/js/terminal/runtime-02.js) must let a forced
// reassert (opts.force === true) record the grid through the
// measurement chokepoint (_recordTerminalFitMeasurement) and guarantee its exact claim
// even when a semantically unchanged record is not yet accepted. Case A pins that
// behavior; Case B documents the unchanged non-forced path.


const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const runtimePath = path.join(root, 'public', 'js', 'terminal', 'runtime-02.js');
const source = fs.readFileSync(runtimePath, 'utf8');
const { text } = extractFunctionSource(source, '_sendTerminalResizeIfChanged', { kind: 'function' });

// eslint-disable-next-line no-new-func
function loadFn(context) {
  return new Function('context', `with (context) { return (${text}); }`)(context);
}

function fakeSession() {
  return { _id: 'sess-1', term: { cols: 80, rows: 24 } };
}

function makeContext(overrides = {}) {
  const state = { _socketGeneration: 1, sessions: new Map() };
  return Object.assign(
    {
      Number,
      Date,
      state,
      window: { TerminalGeometryClaim: {} },
      send() {},
      _sessionViewState() { return null; },
      _isAgentTuiSession() { return false; },
      _isSessionStreaming() { return false; },
      _deferResizeDuringStream() {},
      // Force the "not accepted" path: no measurement is ever the accepted current
      // one, regardless of force, so both cases exercise the same gate the brief
      // names (_terminalMeasurementLedger / _sessionGeometryRuntimeFor(s) lookup).
      _currentTerminalGeometryMeasurementV2() { return null; },
      _sessionGeometrySnapshot() { return {}; },
      _isAgentMicroRowsFlapDims() { return false; },
      _recordRowsFlapDiagnostic() {},
      _markClientUiRefreshOutputSuppression() {},
      _terminalResizeEmitSite(x) { return x; },
      _terminalRestoreDimsAreMeasured() { return false; },
      terminalGridProvenance() { return 'measured'; },
      _sessionGeometryRuntimeFor() { return null; },
      _sendTerminalGeometryClaimV2() {},
      _recordTerminalFitMeasurement() { return { measurementId: 1 }; },
    },
    overrides,
  );
}

test('case A: forced reassert records its fit and guarantees one geometry claim', () => {
  const claimCalls = [];
  const measurementCalls = [];
  const context = makeContext({
    _sendTerminalGeometryClaimV2(...args) { claimCalls.push(args); },
    _recordTerminalFitMeasurement(...args) {
      measurementCalls.push(args);
      return { measurementId: 1 };
    },
  });
  const fn = loadFn(context);
  const s = fakeSession();

  fn(s, 'sess-1', 'test-force', { force: true, cols: 120, rows: 40 });

  assert.equal(
    measurementCalls.length,
    1,
    `expected _recordTerminalFitMeasurement called exactly once; got ${measurementCalls.length}`,
  );
  if (measurementCalls.length === 1) {
    assert.equal(measurementCalls[0][0], s, '_recordTerminalFitMeasurement must be called with the session');
    assert.equal(measurementCalls[0][1], 'sess-1', '_recordTerminalFitMeasurement must be called with the id');
    assert.deepEqual(
      measurementCalls[0][2],
      { cols: 120, rows: 40 },
      '_recordTerminalFitMeasurement must be called with the forced { cols, rows }',
    );
  }
  assert.equal(
    claimCalls.length,
    1,
    `expected _sendTerminalGeometryClaimV2 called exactly once to guarantee the forced proof; got ${claimCalls.length} call(s)`,
  );
});

test('case B: non-forced resize with an unaccepted measurement still sends a geometry claim', () => {
  const claimCalls = [];
  const measurementCalls = [];
  const context = makeContext({
    _sendTerminalGeometryClaimV2(...args) { claimCalls.push(args); },
    _recordTerminalFitMeasurement(...args) {
      measurementCalls.push(args);
      return { measurementId: 1 };
    },
  });
  const fn = loadFn(context);
  const s = fakeSession();

  fn(s, 'sess-1', 'test-no-force', { cols: 120, rows: 40 });

  assert.equal(
    claimCalls.length,
    1,
    `expected _sendTerminalGeometryClaimV2 called exactly once on the non-forced path; got ${claimCalls.length}`,
  );
  assert.equal(
    measurementCalls.length,
    0,
    `expected _recordTerminalFitMeasurement NOT called on the non-forced path; got ${measurementCalls.length}`,
  );
});
