'use strict';

// The claim-ACK deadline. An earlier change stopped a pending geometry claim from gating raw INPUT
// directly, but nothing bounds the wait for the ACK itself, so a lost/dropped ack leaves
// `_terminalGeometryClaimAwaitingV2` set forever -- no further measurement commits, renderDegraded
// latches, resize adoption stalls. This file:
//   1. vm-slices the pure decision helper `_geometryClaimAckDeadlineDecision` and exercises its
//      truth table directly (no DOM/browser needed -- it takes plain data).
//   2. vm-slices the wiring `_evaluateGeometryClaimAckDeadline` with the re-mint function
//      (`_reclaimGeometryAfterRevoke`) and beacon reporter mocked/injected, to prove the deadline
//      re-mints exactly once past 5s, not before, and that a queued claim is bounded by its own
//      replay deadline (kept while the replay is due, abandoned past it) rather than re-minted.
//   3. vm-slices `_evaluateGeometryClaimAckDeadline` TOGETHER WITH THE REAL
//      `_reclaimGeometryAfterRevoke` to prove the
//      shared 3-reclaims-per-30s budget is actually reused, not reinvented, and that bound
//      exhaustion reports the exhaustion beacon exactly once.
//   4. RED-FIRST against a pinned pre-fix base: neither
//      the decision helper nor the evaluator exist there.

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
const METRICS_REL = path.join('packages', 'ctm', 'lib', 'resume-client-metrics.js');
// A placeholder base; no such commit exists in the public history, so the RED-FIRST assertions
// below skip unless a caller pins a real pre-fix tree locally.
const BASE_SHA = 'deadbeef';

const indexHtmlPath = path.join(__dirname, '..', 'public', 'index.html');
const indexHtmlSrc = readDashboardClientSource(path.join(__dirname, '..'));
const geometryRuntimeSrc = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-01.js'), 'utf8',
);

// Same brace-counting slice used by tests/activation-wedge-clock.test.js.

function sliceConst(src, marker) {
  const start = src.indexOf(marker);
  assert.ok(start >= 0, 'could not find ' + marker);
  const end = src.indexOf('\n\n', start);
  assert.ok(end >= 0);
  return src.slice(start, end);
}

// (2) evaluator with a MOCKED re-mint function -- isolates the deadline/queued/threshold logic
// from _reclaimGeometryAfterRevoke's own internal budget. The evaluator now also owns the queued
// deadline, so its two helpers and both deadline constants are loaded alongside it, and the
// geometry runtime the abandon path clears flags on is stubbed.
function loadEvaluatorWithMockedReclaim(src, reclaimReturn) {
  const reclaimCalls = [];
  const beaconCalls = [];
  const runtimeCalls = [];
  const sandbox = {
    Math, Number, module: {},
    _reclaimGeometryAfterRevoke: (s, id, reason) => {
      reclaimCalls.push({ s, id, reason });
      return reclaimReturn;
    },
    _reportResumeBeacon: (...args) => { beaconCalls.push(args); },
    _sessionGeometryRuntimeFor: () => ({
      setPending: (value) => { runtimeCalls.push(['setPending', value]); },
      setQueued: (value) => { runtimeCalls.push(['setQueued', value]); },
    }),
  };
  vm.createContext(sandbox);
  const constants = `${sliceConst(src, 'const GEOMETRY_CLAIM_ACK_DEADLINE_MS')}\n`
    + sliceConst(src, 'const GEOMETRY_QUEUED_CLAIM_DUE_GRACE_MS');
  const decisionFn = extractFunctionSource(src, '_geometryClaimAckDeadlineDecision', { kind: 'function' }).text;
  const queuedDeadlineFn = extractFunctionSource(src, '_geometryQueuedClaimDeadlineMs', { kind: 'function' }).text;
  const abandonFn = extractFunctionSource(src, '_abandonQueuedTerminalGeometryClaimV2', { kind: 'function' }).text;
  const evalFn = extractFunctionSource(src, '_evaluateGeometryClaimAckDeadline', { kind: 'function' }).text;
  vm.runInContext(
    `${constants}\n${decisionFn}\n${queuedDeadlineFn}\n${abandonFn}\n${evalFn}\n` +
    'module.exports = { decision: _geometryClaimAckDeadlineDecision, evaluate: _evaluateGeometryClaimAckDeadline };',
    sandbox,
  );
  return { ...sandbox.module.exports, reclaimCalls, beaconCalls, runtimeCalls };
}

// (3) evaluator wired to the REAL _reclaimGeometryAfterRevoke so the
// shared 3/30s budget is genuinely exercised, not assumed.
function loadEvaluatorWithRealReclaim(src) {
  const beaconCalls = [];
  const measurementCalls = [];
  const sandbox = {
    Math, Number, Date, module: {},
    state: { _socketGeneration: 1 },
    _recordTerminalFitMeasurement: (...args) => {
      measurementCalls.push(args);
      return { measurementId: 7 };
    },
    _reportResumeBeacon: (...args) => { beaconCalls.push(args); },
    _sessionGeometryRuntimeFor: () => ({ setPending() {}, setQueued() {} }),
  };
  vm.createContext(sandbox);
  const revokeConstants = sliceConst(geometryRuntimeSrc, 'const GEOMETRY_REVOKE_RECLAIM_MAX');
  const reclaimFn = extractFunctionSource(geometryRuntimeSrc, '_reclaimGeometryAfterRevoke', { kind: 'function' }).text;
  const deadlineConstants = `${sliceConst(src, 'const GEOMETRY_CLAIM_ACK_DEADLINE_MS')}\n`
    + sliceConst(src, 'const GEOMETRY_QUEUED_CLAIM_DUE_GRACE_MS');
  const decisionFn = extractFunctionSource(src, '_geometryClaimAckDeadlineDecision', { kind: 'function' }).text;
  const queuedDeadlineFn = extractFunctionSource(src, '_geometryQueuedClaimDeadlineMs', { kind: 'function' }).text;
  const abandonFn = extractFunctionSource(src, '_abandonQueuedTerminalGeometryClaimV2', { kind: 'function' }).text;
  const evalFn = extractFunctionSource(src, '_evaluateGeometryClaimAckDeadline', { kind: 'function' }).text;
  vm.runInContext(
    `${revokeConstants}\n${reclaimFn}\n${deadlineConstants}\n${decisionFn}\n${queuedDeadlineFn}\n${abandonFn}\n${evalFn}\n` +
    'module.exports = { evaluate: _evaluateGeometryClaimAckDeadline, reclaim: _reclaimGeometryAfterRevoke };',
    sandbox,
  );
  return { ...sandbox.module.exports, beaconCalls, measurementCalls };
}

function fakeSession(overrides) {
  return {
    _id: 'sess-1',
    term: { cols: 80, rows: 24 },
    _terminalGeometryClaimAwaitingV2: { measurementId: 7, claimKey: '1:7:test-claim' },
    _terminalGeometryClaimQueuedV2: null,
    _terminalGeometryClaimSentAtV2: 1,
    ...overrides,
  };
}

test('pure decision: awaitingMs under 5000ms does not fire', () => {
  const { decision } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const result = decision({ sentAt: 1000 }, 5999);
  assert.equal(result.fire, false);
  assert.equal(result.awaitingMs, 4999);
});

test('pure decision: awaitingMs at/over 5000ms fires', () => {
  const { decision } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const result = decision({ sentAt: 1000 }, 6000);
  assert.equal(result.fire, true);
  assert.equal(result.awaitingMs, 5000);
});

test('pure decision: no sentAt (not awaiting) never fires', () => {
  const { decision } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const result = decision({ sentAt: 0 }, 999999);
  assert.equal(result.fire, false);
  assert.equal(result.awaitingMs, 0);
});

test('awaiting claim, no ACK, fake clock advanced 6s -> re-mint invoked exactly once, claim re-sent', () => {
  const { evaluate, reclaimCalls } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const s = fakeSession({});
  const kept = evaluate(s, 6001); // sentAt=1, awaitingMs=6000 >= 5000
  assert.equal(kept, true, 'evaluator keeps the sweep alive while the deadline machinery ran');
  assert.equal(reclaimCalls.length, 1, 're-mint must fire exactly once');
  assert.equal(reclaimCalls[0].id, 'sess-1');
  assert.equal(reclaimCalls[0].reason, 'ack-deadline');
});

test('NOT re-minted before 5s', () => {
  const { evaluate, reclaimCalls } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const s = fakeSession({ _terminalGeometryClaimSentAtV2: 1000 });
  const kept = evaluate(s, 4999); // awaitingMs = 3999 < 5000
  assert.equal(kept, true, 'still armed (awaiting), but no re-mint yet');
  assert.equal(reclaimCalls.length, 0);
});

test('queued claim before its replay deadline stays armed and is not re-minted', () => {
  const { evaluate, reclaimCalls } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const s = fakeSession({
    _terminalGeometryClaimQueuedV2: { measurementId: 7, dueAt: 0 },
    _terminalGeometryClaimSentAtV2: 1000,
    _terminalGeometryClaimSentKeyV2: '1:7:test-claim',
  });
  const kept = evaluate(s, 1000 + 14999); // sentAt + 15s deadline, one tick before it
  assert.equal(kept, true, 'a queued claim is a deferred decision, not an unbounded wait');
  assert.equal(reclaimCalls.length, 0, 'no re-mint while the server replay is still due');
  assert.ok(s._terminalGeometryClaimQueuedV2, 'the queued flag is kept while the replay is due');
  assert.equal(s._terminalGeometryClaimSentKeyV2, '1:7:test-claim', 'and so is the dedupe key');
});

test('queued claim past its replay deadline is abandoned, still without a re-mint', () => {
  const { evaluate, reclaimCalls, runtimeCalls } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const s = fakeSession({
    _terminalGeometryClaimQueuedV2: { measurementId: 7, dueAt: 0 },
    _terminalGeometryClaimSentAtV2: 1000,
    _terminalGeometryClaimSentKeyV2: '1:7:test-claim',
  });
  const kept = evaluate(s, 1000 + 15000); // sentAt + 15s deadline, on the tick
  assert.equal(kept, true, 'the evaluator keeps the sweep alive on the tick it abandons on');
  assert.equal(reclaimCalls.length, 0, 'abandoning a queued claim never puts a claim on the wire');
  assert.equal(s._terminalGeometryClaimQueuedV2, null, 'the queued flag is cleared');
  assert.equal(s._terminalGeometryClaimAwaitingV2, null, 'the awaiting record is cleared');
  assert.equal(s._terminalGeometryClaimSentKeyV2, null, 'and the dedupe key, so the next keystroke re-asks');
  assert.deepEqual(
    runtimeCalls,
    [['setPending', false], ['setQueued', false]],
    'the abandon path drops the pending/queued indicators on the geometry runtime',
  );
});

test('queued claim carrying a replay due time is bounded by dueAt + 5s', () => {
  const { evaluate, reclaimCalls } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const s = fakeSession({
    _terminalGeometryClaimQueuedV2: { measurementId: 7, dueAt: 100000 },
    _terminalGeometryClaimSentAtV2: 1,
    _terminalGeometryClaimSentKeyV2: '1:7:test-claim',
  });
  assert.equal(evaluate(s, 104999), true, 'still armed just before dueAt + 5s');
  assert.ok(s._terminalGeometryClaimQueuedV2, 'and still queued');
  assert.equal(evaluate(s, 105000), true, 'abandons on the dueAt + 5s tick, sweep stays alive');
  assert.equal(s._terminalGeometryClaimQueuedV2, null, 'the queued claim is abandoned at dueAt + 5s');
  assert.equal(reclaimCalls.length, 0, 'the queued bound never re-mints');
});

test('not awaiting at all -> evaluator no-ops', () => {
  const { evaluate, reclaimCalls } = loadEvaluatorWithMockedReclaim(indexHtmlSrc, true);
  const s = fakeSession({ _terminalGeometryClaimAwaitingV2: null });
  const kept = evaluate(s, 999999);
  assert.equal(kept, false);
  assert.equal(reclaimCalls.length, 0);
});

test('4th re-mint inside 30s does NOT fire; exhaustion diag emitted exactly once', () => {
  const { evaluate, beaconCalls, measurementCalls } = loadEvaluatorWithRealReclaim(indexHtmlSrc);
  const s = fakeSession({});
  // Simulate 4 separate stalled-claim episodes inside the same 30s shared reclaim budget: each
  // iteration re-arms the awaiting/sentAt fields the way a fresh claim send would, but the
  // REAL _reclaimGeometryAfterRevoke's `s._revokeReclaimTimestamps` bound is never reset --
  // it belongs to the session, not the episode.
  for (let i = 0; i < 4; i++) {
    s._terminalGeometryClaimAwaitingV2 = { measurementId: 7, claimKey: '1:7:test-claim' };
    s._terminalGeometryClaimQueuedV2 = null;
    s._terminalGeometryClaimSentAtV2 = 1;
    evaluate(s, 6000);
  }
  assert.equal(measurementCalls.length, 3, 'only 3 re-mints may succeed inside the shared 30s budget');
  const exhaustionBeacons = beaconCalls.filter((args) => args[0] === 'geometry-claim-ack-deadline-exhausted');
  assert.equal(exhaustionBeacons.length, 1, 'exhaustion must be reported exactly once, not once per over-budget tick');
  const details = exhaustionBeacons[0][3];
  assert.equal(details.attempts, 3);
  assert.equal(details.awaitingMs, 5999);
  assert.equal(details.measurementId, 7);
});

test('source pin: the 1s readiness monitor calls the claim-ACK-deadline evaluator', () => {
  const monitorStart = indexHtmlSrc.indexOf('function _sweepVisibleSessionReadinessAndPaint');
  assert.ok(monitorStart >= 0);
  const monitorEnd = indexHtmlSrc.indexOf('\nfunction ', monitorStart + 40);
  const monitorBody = indexHtmlSrc.slice(monitorStart, monitorEnd);
  assert.match(monitorBody, /_evaluateGeometryClaimAckDeadline\(s, now\)/);
  assert.match(monitorBody, /if \(_evaluateGeometryClaimAckDeadline\(s, now\)\) keepRunning = true;/);
});

test('source pin: the evaluator reuses _reclaimGeometryAfterRevoke, not a new re-mint path', () => {
  const body = extractFunctionSource(indexHtmlSrc, '_evaluateGeometryClaimAckDeadline', { kind: 'function' }).text;
  assert.match(body, /_reclaimGeometryAfterRevoke\(s, id, 'ack-deadline'\)/);
  assert.doesNotMatch(body, /_requestTerminalGeometryOwnershipForInput|_terminalLocalFitProposal/,
    'must not invent a parallel re-mint path');
});

test('source pin: claim send site stamps _terminalGeometryClaimSentAtV2', () => {
  const sendFn = extractFunctionSource(indexHtmlSrc, '_sendTerminalGeometryClaimV2', { kind: 'function' }).text;
  assert.match(sendFn, /s\._terminalGeometryClaimSentAtV2 = Date\.now\(\);/);
});

test('source pin: every _terminalGeometryClaimAwaitingV2 = null clear site also clears the timestamp', () => {
  const clearSites = [...indexHtmlSrc.matchAll(/s\._terminalGeometryClaimAwaitingV2 = null;/g)];
  assert.ok(clearSites.length >= 5, 'expected multiple awaiting-clear sites');
  for (const match of clearSites) {
    const windowSrc = indexHtmlSrc.slice(match.index, match.index + 400);
    assert.match(
      windowSrc,
      /s\._terminalGeometryClaimSentAtV2 = 0;/,
      `awaiting-clear site at offset ${match.index} must also clear the ack-deadline timestamp`,
    );
  }
});

test('server allowlist: geometry-claim-ack-deadline-exhausted is registered (mirrors activation-transaction-expired)', () => {
  const { METRICS } = require('../lib/resume-client-metrics');
  assert.ok(METRICS.has('activation-transaction-expired'), 'sanity: the pinned sibling is present');
  assert.ok(METRICS.has('geometry-claim-ack-deadline-exhausted'));
});

test('server sanitizer accepts the geometry-claim-ack-deadline-exhausted metric with its detail fields', () => {
  const { METRICS } = require('../lib/resume-client-metrics');
  // Load the private sanitizer indirectly via the rollup, which is exported.
  const metricsMod = require('../lib/resume-client-metrics');
  const rollup = new metricsMod.ResumeClientMetricRollup();
  const stored = rollup.add({
    metric: 'geometry-claim-ack-deadline-exhausted',
    sessionId: 'sess-1',
    ms: 0,
    attempts: 3,
    awaitingMs: 5999,
    measurementId: 7,
  });
  assert.ok(stored, 'metric must be accepted');
  assert.equal(stored.attempts, 3);
  assert.equal(stored.awaitingMs, 5999);
  assert.equal(stored.measurementId, 7);
  void METRICS;
});

test('RED-FIRST: at the pinned base, the claim-ACK deadline machinery does not exist yet', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  let baseSrc;
  try {
    baseSrc = execFileSync('git', ['show', `${BASE_SHA}:packages/ctm/public/index.html`], { env: sanitizedGitEnv(), cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    assert.fail(`could not read base index.html from git history: ${err.message}`);
  }
  assert.doesNotMatch(baseSrc, /_geometryClaimAckDeadlineDecision/,
    'base must not already have the decision helper');
  assert.doesNotMatch(baseSrc, /_evaluateGeometryClaimAckDeadline/,
    'base must not already have the evaluator');
  assert.doesNotMatch(baseSrc, /_terminalGeometryClaimSentAtV2/,
    'base must not already carry the claim-sent timestamp');
  // And the current tree DOES have it.
  assert.match(indexHtmlSrc, /function _geometryClaimAckDeadlineDecision\(state, nowMs\)/);
});

test('RED-FIRST: at the pinned base, the metrics allowlist does not have the new metric name', (t) => {
  if (!requireGitObject(BASE_SHA, t)) return;
  let baseSrc;
  try {
    baseSrc = execFileSync('git', ['show', `${BASE_SHA}:packages/ctm/lib/resume-client-metrics.js`], { env: sanitizedGitEnv(), cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  } catch (err) {
    assert.fail(`could not read base resume-client-metrics.js from git history: ${err.message}`);
  }
  assert.doesNotMatch(baseSrc, /geometry-claim-ack-deadline-exhausted/);
});
