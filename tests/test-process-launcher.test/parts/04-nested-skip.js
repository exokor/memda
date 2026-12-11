'use strict';
const S = require('../state');
const pfakeTimers = require('./01-fake-timers');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const DIAG_PROCESS_TIMEOUT_MS = 300;



// The one expectation every DIAG-1 reference must satisfy: absolute, a child of the
// suite's OWN published owner (`result.cacheEvidenceRoot`, the actual outputRoot --
// never merely `dirname(resultPath)/.output`, which is only that owner's parent), in
// the production reports/<suiteId>-<pid>/<file>-a<attempt>/ leaf, naming the attempt
// it belongs to, readable, and the SIGUSR2 report of the pid it was copied from.
function assertDiagnosticCustody(recorded, { owner, resultPath, attempt, relFile = null, pid, label }) {
  assert.equal(path.isAbsolute(owner), true, `${label}: the suite's own evidence owner must be absolute, got ${owner}`);
  const outputParent = path.join(path.dirname(resultPath), '.output');
  assert.notEqual(owner, outputParent, `${label}: the owner is the suite's own .output/<suiteId> root, not its parent`);
  assert.equal(owner.startsWith(outputParent + path.sep), true, `${label}: the owner must be this result's own .output/<suiteId> root, got ${owner}`);
  const leaf = relFile === null ? null : `${relFile.split('/').join('__')}-a${attempt}`;
  const reports = recorded.filter((entry) => entry.endsWith('.json'));
  const samples = recorded.filter((entry) => entry.endsWith('.txt'));
  assert.equal(reports.length, 1, `${label}: exactly one JSON report is recorded, got ${JSON.stringify(recorded)}`);
  assert.equal(samples.length, 1, `${label}: the sample it was captured with is retained too, got ${JSON.stringify(recorded)}`);
  assert.equal(samples[0].endsWith(`sample.${pid}.txt`), true, `${label}: the sample keeps its own pid name, got ${samples[0]}`);
  for (const entry of recorded) {
    assert.equal(path.isAbsolute(entry), true, `${label}: an explicit resultPath records an ABSOLUTE reference, got ${entry}`);
    assert.ok(entry.startsWith(owner + path.sep), `${label}: ${entry} must live under the suite's own evidence owner ${owner}`);
    const segments = path.relative(owner, entry).split(path.sep);
    assert.equal(segments[0], 'reports', `${label}: ${entry} must sit in the owner's own reports/ leaf, got ${segments.join('/')}`);
    assert.match(segments[1], new RegExp(`-${process.pid}$`),
      `${label}: the per-process isolation segment must end with -${process.pid}, got ${segments[1]}`);
    if (leaf === null) assert.equal(segments[2].endsWith(`-a${attempt}`), true, `${label}: the leaf must name attempt ${attempt}, got ${segments[2]}`);
    else assert.equal(segments[2], leaf, `${label}: the recorded path must name the file+attempt leaf, got ${segments[2]}`);
    assert.equal(fs.existsSync(entry), true, `${label}: the recorded reference must be readable at ${entry}`);
  }
  assert.equal(path.dirname(reports[0]), path.dirname(samples[0]), `${label}: report and sample share one attempt directory`);
  const parsed = JSON.parse(fs.readFileSync(reports[0], 'utf8'));
  assert.equal(parsed.header.processId, pid, `${label}: the persisted bytes must be the report of pid ${pid}`);
  assert.equal(parsed.header.trigger, 'Signal', `${label}: the persisted bytes must be the SIGUSR2 diagnostic`);
}

// AC1: production's own teardown is a NEGATIVE-pid group broadcast, so prove the
// MODEL saw it instead of the modelled child closing itself. Nothing here reaches a
// real process: the wrapper's only callee is the r1 recording stub.
function assertGroupTeardown(state, child, { expectKill = false, label } = {}) {
  const seen = state.groupSignals.filter((entry) => entry.pid === child.pid);
  assert.ok(seen.some((entry) => entry.signal === 'SIGTERM'),
    `${label}: the modelled group must receive the launcher's own SIGTERM broadcast, got ${JSON.stringify(seen)}`);
  if (expectKill) {
    assert.ok(seen.some((entry) => entry.signal === 'SIGKILL'),
      `${label}: the escalation must reach the modelled group as SIGKILL, got ${JSON.stringify(seen)}`);
    assert.equal(child.closedBy, 'group:SIGKILL', `${label}: the modelled child must close on the group SIGKILL escalation`);
  } else {
    assert.equal(child.closedBy, 'group:SIGTERM', `${label}: the modelled child must close on the group SIGTERM`);
  }
  assert.deepEqual(state.childSignals.filter((entry) => entry.pid === child.pid).map((entry) => entry.signal), ['SIGUSR2'],
    `${label}: the modelled child is notified with SIGUSR2 and closed by the GROUP broadcast, never by a child.kill()`);
}

// The common public runSuite inputs: one explicit, ABSOLUTE result path in a sibling
// directory, so the owner each case proves is the result's own and never the
// checkout or the disposable run root.
function diagSuiteRequest(rig, files) {
  return {
    project: 'ctm', rootDir: rig.world, runRoot: rig.runRoot, lane: 'unit', mode: 'development',
    files, baseEnv: { PATH: process.env.PATH }, fileTimeoutMs: 30_000,
    processTimeoutMs: DIAG_PROCESS_TIMEOUT_MS,
    tree: 'a'.repeat(40), artifactDigest: 'b'.repeat(64), resultPath: rig.resultPath,
  };
}


// Nested observations are native directives, independent of depth-0 verdict records.
function nestedSkipObservationTap() {
  return pfakeTimers.completionTap({ body: [
    '# Subtest: outer observations',
    '    ok 1 - repeated native label # SKIP host unavailable',
    '    ok 2 - repeated native label # SKIP',
    '    # Subtest: inner observations',
    '        not ok 1 - native pending label # TODO implementation pending',
    '        1..1',
    '    ok 3 - inner observations',
    '    ok 4 - executed control',
    '    1..4',
    'ok 1 - outer observations',
    'ok 2 - top native label # SKIP top reason',
  ].join('\n'), plan: 2, tests: 5, suites: 2, pass: 1, skipped: 3, todo: 1 });
}

function nestedSkipObservationInventory() {
  return [
    { id: 'repeated native label', name: 'repeated native label', reason: 'host unavailable', kind: 'SKIP' },
    { id: 'repeated native label', name: 'repeated native label', reason: '', kind: 'SKIP' },
    { id: 'native pending label', name: 'native pending label', reason: 'implementation pending', kind: 'TODO' },
    { id: 'top native label', name: 'top native label', reason: 'top reason', kind: 'SKIP' },
  ];
}

function sortSkipObservations(rows) {
  return [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
exports.assertDiagnosticCustody = assertDiagnosticCustody;
exports.assertGroupTeardown = assertGroupTeardown;
exports.diagSuiteRequest = diagSuiteRequest;
exports.nestedSkipObservationTap = nestedSkipObservationTap;
exports.nestedSkipObservationInventory = nestedSkipObservationInventory;
exports.sortSkipObservations = sortSkipObservations;
