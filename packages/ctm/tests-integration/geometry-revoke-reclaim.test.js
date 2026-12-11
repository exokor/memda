'use strict';

// The 125s revoke-without-re-arm wedge -- the geometry-lease
// revoke handler was pure teardown with no re-claim, recovered only by a coincidental user click.
// This file:
//   1. vm-slices `_reclaimGeometryAfterRevoke` out of index.html and exercises its truth table
//      directly against stubbed `_recordTerminalFitMeasurement` / `_reportResumeBeacon` (no
//      DOM/browser needed).
//   2. Pins the wiring: `_onTerminalGeometryOwnerRevoked` calls the reclaim helper
//      on the visible branch and defers via `_geometryReclaimOnVisible` otherwise; both consume
//      sites (`_claimActivationFocusAfterCoverRelease`, the visibilitychange-visible sweep) clear
//      and consume the deferred flag before evaluating the wedge clock.
//   3. RED-FIRST against the base commit: neither
//      the helper nor the deferred-flag wiring exist there, proving these assertions exercise
//      code this change actually added.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { requireGitObject } = require('../tests/helpers/git-history');
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { readDashboardClientSource } = require('../tests/helpers/dashboard-client-source');

const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const INDEX_HTML_REL = path.join('packages', 'ctm', 'public', 'index.html');
const BASE_SHA = '0000000';

const indexHtmlPath = path.join(__dirname, '..', 'public', 'index.html');
const indexHtmlSrc = readDashboardClientSource(path.join(__dirname, '..'));

// Same brace-counting slice used by tests/activation-wedge-clock.test.js and
// tests/activation-transaction-age.test.js -- index.html isn't require()-able, so the function
// under test is extracted as source text and run in a sandbox.

function loadReclaimHelper(src, { recordTerminalFitMeasurement, reportResumeBeacon } = {}) {
  const constStart = src.indexOf('const GEOMETRY_REVOKE_RECLAIM_MAX');
  assert.ok(constStart >= 0, 'could not find GEOMETRY_REVOKE_RECLAIM_MAX constants');
  const constEnd = src.indexOf('\n\n', constStart);
  const constants = src.slice(constStart, constEnd);
  const fnSrc = extractFunctionSource(src, '_reclaimGeometryAfterRevoke', { kind: 'function' }).text;
  const sandbox = {
    Number, Date, Math, Array,
    state: { _socketGeneration: 1 },
    _recordTerminalFitMeasurement: recordTerminalFitMeasurement || (() => null),
    _reportResumeBeacon: reportResumeBeacon || (() => {}),
    module: {},
  };
  vm.createContext(sandbox);
  vm.runInContext(
    `${constants}\n${fnSrc}\nmodule.exports = _reclaimGeometryAfterRevoke;`,
    sandbox,
  );
  return sandbox.module.exports;
}

// ---- Source pins -----------------------------------------------------------------------

test('_onTerminalGeometryOwnerRevoked calls _reclaimGeometryAfterRevoke on the visible branch', () => {
  const body = extractFunctionSource(indexHtmlSrc, '_onTerminalGeometryOwnerRevoked', { kind: 'function' }).text;
  assert.match(body, /_reclaimGeometryAfterRevoke\(s, id, msg\?\.reason\)/);
  assert.match(body, /document\.visibilityState === 'visible'/);
});

test('_onTerminalGeometryOwnerRevoked defers via _geometryReclaimOnVisible when not visible', () => {
  const body = extractFunctionSource(indexHtmlSrc, '_onTerminalGeometryOwnerRevoked', { kind: 'function' }).text;
  assert.match(body, /s\._geometryReclaimOnVisible = true;/);
});

test('_reclaimGeometryAfterRevoke calls _recordTerminalFitMeasurement', () => {
  const body = extractFunctionSource(indexHtmlSrc, '_reclaimGeometryAfterRevoke', { kind: 'function' }).text;
  assert.match(body, /_recordTerminalFitMeasurement\(s, id, renderedGrid\)/);
});

test('_reclaimGeometryAfterRevoke never re-measures the pane', () => {
  const body = extractFunctionSource(indexHtmlSrc, '_reclaimGeometryAfterRevoke', { kind: 'function' }).text;
  assert.doesNotMatch(body, /fitAddon\.fit\(/);
  assert.doesNotMatch(body, /_measureTerminal/);
});

test('_reclaimGeometryAfterRevoke reads the RENDERED grid, not a fresh proposal', () => {
  const body = extractFunctionSource(indexHtmlSrc, '_reclaimGeometryAfterRevoke', { kind: 'function' }).text;
  assert.match(body, /cols: Number\(s\.term\?\.cols \|\| 0\)/);
  assert.match(body, /rows: Number\(s\.term\?\.rows \|\| 0\)/);
});

// ---- Source pins for both consume sites -------------------------------------------------

test('switch-in path consumes the deferred geometry flag without activating recovery', () => {
  const body = extractFunctionSource(indexHtmlSrc, '_claimActivationFocusAfterCoverRelease', { kind: 'function' }).text;
  const flagIdx = body.indexOf('_geometryReclaimOnVisible === true');
  const reclaimIdx = body.indexOf('_reclaimGeometryAfterRevoke(');
  assert.ok(flagIdx >= 0, 'must check the deferred flag');
  assert.ok(reclaimIdx > flagIdx, 'must call the reclaim helper after checking the flag');
  assert.doesNotMatch(body, /_evaluateActivationWedgeClock|_requestStateSyncKeyframe/);
  assert.match(body, /selectedSession\._geometryReclaimOnVisible = false;/, 'the flag must be cleared before consuming it (no re-entry hazard)');
});

test('visibilitychange consumes deferred geometry without activating recovery', () => {
  const visibilityReclaim = indexHtmlSrc.indexOf('// Consume any deferred geometry reclaim');
  assert.ok(visibilityReclaim >= 0, 'could not find the visibility geometry reclaim block');
  const window_ = indexHtmlSrc.slice(visibilityReclaim, visibilityReclaim + 900);
  const flagIdx = window_.indexOf('_geometryReclaimOnVisible === true');
  const reclaimIdx = window_.indexOf('_reclaimGeometryAfterRevoke(');
  assert.ok(flagIdx >= 0, 'must check the deferred flag');
  assert.ok(reclaimIdx > flagIdx, 'must call the reclaim helper after checking the flag');
  assert.doesNotMatch(window_, /_evaluateActivationWedgeClock|_requestStateSyncKeyframe/);
  assert.match(window_, /visibleSession\._geometryReclaimOnVisible = false;/, 'the flag must be cleared before consuming it (no re-entry hazard)');
});

// ---- Pure behavior (vm-slice) ------------------------------------------------------------

test('zero grid in either dimension -> false, no measurement/beacon calls', () => {
  const calls = { measure: 0, beacon: 0 };
  const reclaim = loadReclaimHelper(indexHtmlSrc, {
    recordTerminalFitMeasurement: () => { calls.measure++; return { measurementId: 1 }; },
    reportResumeBeacon: () => { calls.beacon++; },
  });
  const s = { term: { cols: 0, rows: 24 } };
  const result = reclaim(s, 'sess-1', 'unsubscribe');
  assert.equal(result, false);
  assert.equal(calls.measure, 0);
  assert.equal(calls.beacon, 0);
});

test('zero rows -> false, no calls', () => {
  const calls = { measure: 0, beacon: 0 };
  const reclaim = loadReclaimHelper(indexHtmlSrc, {
    recordTerminalFitMeasurement: () => { calls.measure++; return { measurementId: 1 }; },
    reportResumeBeacon: () => { calls.beacon++; },
  });
  const s = { term: { cols: 80, rows: 0 } };
  const result = reclaim(s, 'sess-1', 'unsubscribe');
  assert.equal(result, false);
  assert.equal(calls.measure, 0);
  assert.equal(calls.beacon, 0);
});

// The awaiting claim is published BY the measurement helper, as a side effect,
// exactly as production does (_recordTerminalFitMeasurement mints the claim).
// It must NOT be pre-seeded on the session before the call: the helper's entry
// guard ("a parked or queued current-socket claim still owns its measurement")
// correctly refuses to supersede an awaiting claim that is already there, so a
// pre-seeded one short-circuits the whole path this test is about.
function mintingStub(calls, measurementId = 7) {
  return (s, id, grid) => {
    calls.measure++;
    s._terminalGeometryClaimAwaitingV2 = {
      measurementId,
      claimKey: `1:${measurementId}:test-claim`,
    };
    return { measurementId, grid };
  };
}

test('good grid -> measurement minted once, beacon emitted once, returns true', () => {
  const calls = { measure: 0, beacon: 0, beaconArgs: null };
  const reclaim = loadReclaimHelper(indexHtmlSrc, {
    recordTerminalFitMeasurement: mintingStub(calls, 7),
    reportResumeBeacon: (...args) => { calls.beacon++; calls.beaconArgs = args; },
  });
  const s = { term: { cols: 80, rows: 24 } };
  const result = reclaim(s, 'sess-1', 'unsubscribe');
  assert.equal(result, true);
  assert.equal(calls.measure, 1);
  assert.equal(calls.beacon, 1);
  assert.equal(calls.beaconArgs[0], 'revoke-reclaim');
  assert.equal(calls.beaconArgs[1], 'sess-1');
  // Plain-object comparison, not deepEqual: the details object is minted inside the vm sandbox
  // (a different realm), so its Object.prototype differs from this file's -- deepStrictEqual
  // would fail on that alone despite identical structure.
  assert.equal(calls.beaconArgs[3].kind, 'unsubscribe');
  assert.deepEqual(Object.keys(calls.beaconArgs[3]), ['kind']);
});

test('a failed re-mint (measurement helper returns falsy) -> false, beacon not emitted', () => {
  const calls = { measure: 0, beacon: 0 };
  const reclaim = loadReclaimHelper(indexHtmlSrc, {
    recordTerminalFitMeasurement: () => { calls.measure++; return null; },
    reportResumeBeacon: () => { calls.beacon++; },
  });
  const s = { term: { cols: 80, rows: 24 } };
  const result = reclaim(s, 'sess-1', 'unsubscribe');
  assert.equal(result, false);
  assert.equal(calls.measure, 1);
  assert.equal(calls.beacon, 0);
});

test('3 recent reclaim timestamps within the 30s window -> skipped, no calls', () => {
  const calls = { measure: 0, beacon: 0 };
  const reclaim = loadReclaimHelper(indexHtmlSrc, {
    recordTerminalFitMeasurement: () => { calls.measure++; return { measurementId: 1 }; },
    reportResumeBeacon: () => { calls.beacon++; },
  });
  const now = Date.now();
  const s = {
    term: { cols: 80, rows: 24 },
    _revokeReclaimTimestamps: [now - 1000, now - 5000, now - 10000],
  };
  const result = reclaim(s, 'sess-1', 'unsubscribe');
  assert.equal(result, false);
  assert.equal(calls.measure, 0);
  assert.equal(calls.beacon, 0);
});

test('reclaim timestamps older than 30s do not count against the cap', () => {
  const calls = { measure: 0, beacon: 0 };
  const reclaim = loadReclaimHelper(indexHtmlSrc, {
    recordTerminalFitMeasurement: mintingStub(calls, 1),
    reportResumeBeacon: () => { calls.beacon++; },
  });
  const now = Date.now();
  const s = {
    term: { cols: 80, rows: 24 },
    _revokeReclaimTimestamps: [now - 31000, now - 40000],
  };
  const result = reclaim(s, 'sess-1', 'unsubscribe');
  assert.equal(result, true);
  assert.equal(calls.measure, 1);
  assert.equal(calls.beacon, 1);
});

// Pins the entry guard the two tests above must not trip: an awaiting claim for
// the CURRENT socket generation already owns its measurement, so a repeated
// visibility/backstop callback defers to its ACK instead of minting a second
// measurement that would supersede it. Untested before this file was repaired.
test('an awaiting current-socket claim defers instead of re-minting', () => {
  const calls = { measure: 0, beacon: 0 };
  const reclaim = loadReclaimHelper(indexHtmlSrc, {
    recordTerminalFitMeasurement: mintingStub(calls, 9),
    reportResumeBeacon: () => { calls.beacon++; },
  });
  const s = {
    term: { cols: 80, rows: 24 },
    _terminalGeometryClaimAwaitingV2: { measurementId: 4, claimKey: '1:4:in-flight' },
  };
  assert.equal(reclaim(s, 'sess-1', 'unsubscribe'), false);
  assert.equal(calls.measure, 0, 'no second measurement is minted over an awaiting claim');
  assert.equal(calls.beacon, 0);
  // The deferral still records which claim owns the guarded settle fit.
  assert.equal(s._geometryReclaimSettleFitV2.measurementId, 4);
  assert.equal(s._geometryReclaimSettleFitV2.claimKey, '1:4:in-flight');
});

// ---- RED-FIRST -----------------------------------------------------------------------

test('RED-FIRST: at the base commit, _reclaimGeometryAfterRevoke does not exist yet', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  let baseSrc;
  try {
    baseSrc = execFileSync('git', ['show', `${BASE_SHA}:packages/ctm/public/index.html`], { env: sanitizedGitEnv(), cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    assert.fail(`could not read base index.html from git history: ${err.message}`);
  }
  assert.doesNotMatch(baseSrc, /_reclaimGeometryAfterRevoke/, 'base must not already have the reclaim helper');
  assert.doesNotMatch(baseSrc, /_geometryReclaimOnVisible/, 'base must not already have the deferred-flag wiring');
  // And the current tree DOES have it -- proving this change is what added it.
  assert.match(indexHtmlSrc, /function _reclaimGeometryAfterRevoke\(s, id, reason\)/);
});
