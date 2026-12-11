'use strict';

// Enforcement contract: lifecycle.pressure and
// perf-summary.pressure must be deep-equal on every read -- both endpoints are required to
// expose the SAME PressureVerdict authority object, never a locally re-derived shape.
//
// server.js is too heavyweight to boot in a unit test (real ports, real workers) --
// following the existing convention (the source-text pins in lint/source-pins.json),
// this asserts against the SOURCE TEXT that both apiDiagnosticsLifecycle and
// apiDiagnosticsPerfSummary build their `pressure` response field from the identical single
// call `_loadPressure.getStatus()` -- the one function lib/load-pressure.js exposes -- and
// then separately proves via buildPerfSummary (lib/perf-summary.js, unit-testable directly)
// that perf-summary's `pressure` field is the exact object it was given, never a copy/subset.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildPerfSummary } = require('../lib/perf-summary');
const { createLoadPressureController } = require('../lib/load-pressure');

const root = path.resolve(__dirname, '..');
// apiDiagnosticsPerfSummary moved VERBATIM out of server.js into
// lib/api/diagnostics.js behind the configure(deps) seam, so its body now reads its
// server.js bindings as `_deps.<name>`. Read the module source with the seam prefix
// stripped and appended to server.js, then slice exactly as before (same convention as
// the source-text pins in lint/source-pins.json).
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(root, 'lib', 'api', 'diagnostics.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '')
    .replace(/require\('\.\.\//g, "require('./lib/");

function fnBody(source, signature, windowSize = 4000) {
  const idx = source.indexOf(signature);
  assert.ok(idx >= 0, `could not locate ${signature} in server.js`);
  return source.slice(idx, idx + windowSize);
}

test('apiDiagnosticsLifecycle exposes pressure via _loadPressure.getStatus() verbatim', () => {
  const body = fnBody(server, 'async function apiDiagnosticsLifecycle(');
  assert.match(
    body,
    /pressure:\s*_loadPressure\.getStatus\(\)/,
    'lifecycle must read the ONE pressure authority (_loadPressure.getStatus()), never a locally re-derived {observed, effective, ...} shape',
  );
});

test('apiDiagnosticsPerfSummary threads the SAME _loadPressure.getStatus() object into buildPerfSummary({ pressure })', () => {
  const body = fnBody(server, 'async function apiDiagnosticsPerfSummary(', 9000);
  assert.match(
    body,
    /const pressure = _loadPressure\.getStatus\(\);/,
    'perf-summary must read the same _loadPressure.getStatus() call lifecycle reads',
  );
  const callIdx = body.indexOf('buildPerfSummary({');
  assert.ok(callIdx >= 0, 'buildPerfSummary({...}) call must be present');
  const callBody = body.slice(callIdx, callIdx + 300);
  assert.match(callBody, /\bpressure,/, 'must thread the pressure variable straight into buildPerfSummary, not a derived subset');
});

test('buildPerfSummary exposes pressure verbatim (same reference, not a copy) for deep-equal-on-every-read', () => {
  const controller = createLoadPressureController({ now: () => 1000, hysteresisMs: 30000 });
  const pressure = controller.sample({ loadPerCore: 1.6, elu: 0.1, kernelLevel: 'normal' });
  const summary = buildPerfSummary({ eventLoop: {}, pressure });
  assert.equal(summary.pressure, pressure, 'perf-summary.pressure must be the exact object it was given (reference equality), not a rebuilt copy');
  assert.deepEqual(summary.pressure, pressure);
  // Sanity: the object actually carries the attribution shape this contract exists to
  // protect -- a regression that silently dropped winningTerm/inputs would still pass a naive
  // deep-equal-with-itself check, so assert the shape explicitly too.
  assert.notEqual(summary.pressure.winningTerm, undefined);
  assert.ok(summary.pressure.inputs && typeof summary.pressure.inputs === 'object');
  assert.notEqual(summary.pressure.rule, undefined);
});

test('two reads of the same unchanged _loadPressure status are deep-equal (the property the contract actually guards)', () => {
  const controller = createLoadPressureController({ now: () => 1000, hysteresisMs: 30000 });
  controller.sample({ loadPerCore: 1.6, elu: 0.1, kernelLevel: 'normal' });
  // Simulates apiDiagnosticsLifecycle and apiDiagnosticsPerfSummary each independently calling
  // _loadPressure.getStatus() for their own response -- two separate calls, no sample() in
  // between (matches two close-together GETs against a real server).
  const forLifecycle = controller.getStatus();
  const forPerfSummary = buildPerfSummary({ eventLoop: {}, pressure: controller.getStatus() }).pressure;
  assert.deepEqual(forLifecycle, forPerfSummary, 'lifecycle.pressure and perf-summary.pressure must be deep-equal on every read');
});
