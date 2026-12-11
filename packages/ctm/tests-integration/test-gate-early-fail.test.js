'use strict';
// @test-inputs: ../../../tools/test-gate.sh ../../../tools/lib-test-gate-summary.sh ../../../tools/gate-run-record.js
// Early lint-failure notice. A commit gate whose lint phases fail early must report that
// before its final summary, not only at the end. This file
// pins the two halves of the fix against the REAL tools/test-gate.sh in the private native-counter
// world (tests/helpers/gate-native-counter-fixture.js -- the same world
// tests-integration/test-gate-summary.test.js and tests/test-gate-fail-fast.test.js use):
//
//   * the moment a phase's rc receipt is a terminal FAIL (rc ∉ {"",0,3}) the gate prints
//     `[test-gate] EARLY FAIL: <phase> failed; verdict will be FAIL; remaining phases continue
//     to collect all failures` on its own stdout, from the member's subshell, while the group is
//     still running; and
//   * the durable run record `<XDG_STATE_HOME>/ctm-memda/gate-runs/<runId>/failing.json` -- the
//     file lib/gate-watch.js polls -- exists at that same moment.
//
// The first case also ESTABLISHES the baseline: a G0 LINT failure is not
// skipped by the obligation path -- `run_phase_member` publishes for any terminal FAIL, lint or
// not, so only the stdout line was missing.
//
// Nothing here touches this checkout's own gate, its queue, or ports 3456/3457.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeGateNativeCounterFixture } = require('../../../tests/helpers/gate-native-counter-fixture');

// The gate's run-record root, as tools/gate-run-record.js resolves it: $XDG_STATE_HOME (which the
// fixture pins beside the world) + ctm-memda/gate-runs.
function runRootOf(world) {
  return path.join(world.root, 'xdg-state', 'ctm-memda', 'gate-runs');
}

function readRuns(world) {
  const root = runRootOf(world);
  if (!fs.existsSync(root)) return [];
  // The run root also carries the writer's own retention bookkeeping (a `.prune-stamp` file), so
  // only a 128-bit run id directory counts as a run.
  return fs.readdirSync(root).filter((name) => /^[0-9a-f]{32}$/.test(name)).map((name) => {
    const dir = path.join(root, name);
    const record = (file) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
      } catch {
        return null;
      }
    };
    return { name, dir, started: record('started.json'), failing: record('failing.json'), completed: record('completed.json') };
  });
}

function appendPhaseOverride(world, line) {
  fs.appendFileSync(world.phasesFile, `\n${line}\n`);
}

const EARLY_FAIL_LINE = /^\[test-gate\] EARLY FAIL: doc-lint failed; verdict will be FAIL; remaining phases continue to collect all failures$/m;

test('a G0 lint FAIL prints the EARLY FAIL line and writes failing.json before a later 5 s lane finishes', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  // G0's doc-lint is a real G0 member, stubbed to fail at t≈1 s.
  appendPhaseOverride(world, "PHASE_CMD_doc_lint='sleep 1; exit 1'");
  // A LATER lane runs five seconds and records, at its own START, whether the run record already
  // existed. The gate cannot print anything "during" a completed run, so the proof that the
  // notice is early is that this long lane SAW failing.json before it finished.
  const seen = path.join(world.countersRoot, 'slow-lane-saw-failing.txt');
  appendPhaseOverride(world, `PHASE_CMD_ctm_render_smoke_curated=${world.shQuote(
    `ls ${path.join(runRootOf(world), '*', 'failing.json')} > ${seen} 2>/dev/null || true; sleep 5`,
  )}`);

  const startedMs = Date.now();
  const result = await world.runGate('ac-g1', ['--fast', '--no-cache']);

  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.ok(result.joined, 'the gate process must be joined');
  assert.equal(result.status, 1, `a real FAIL must exit 1:\n${result.stdout.slice(-3000)}`);

  // (a) the one-line notice, printed by the member's own subshell.
  assert.match(result.stdout, EARLY_FAIL_LINE, result.stdout.slice(0, 4000));

  // (b) the durable record the background-gate watcher polls.
  const runs = readRuns(world);
  assert.equal(runs.length, 1, `exactly one run record was created: ${JSON.stringify(runs.map((r) => r.name))}`);
  const [run] = runs;
  assert.equal(run.started.mode, 'fast');
  assert.ok(run.failing, 'failing.json must exist');
  assert.equal(run.failing.phase, 'doc-lint');
  assert.equal(run.failing.rc, 1);
  assert.ok(run.failing.runId === run.name, 'the record names its own run');

  // (c) "early" is a fact, not a hope: the five-second lane started AFTER the record was
  // published, and that lane is itself well before the gate's verdict.
  assert.ok(fs.existsSync(seen), 'the slow lane must have run');
  const sawPaths = fs.readFileSync(seen, 'utf8').split('\n').filter(Boolean);
  assert.ok(sawPaths.length > 0, `the slow lane must have seen failing.json at its start:\n${result.stdout.slice(-2000)}`);
  assert.ok(
    fs.statSync(seen).mtimeMs > run.failing.atMs,
    `failing.json (atMs=${run.failing.atMs}) must predate the slow lane (mtime=${fs.statSync(seen).mtimeMs})`,
  );
  // The gate's own two records date the gap: the notice landed more than five seconds before the
  // run ended, read from the run's own timestamps rather than from this process's clock.
  assert.ok(run.completed, 'completed.json must exist');
  assert.ok(
    run.completed.finishedAtMs - run.failing.atMs > 5000,
    `the notice must land well before the verdict (failing atMs=${run.failing.atMs}, finished atMs=${run.completed.finishedAtMs})`,
  );

  // (d) collect-all is untouched: every later phase still ran (and is reported).
  for (const phase of ['ctm-lint', 'memda-lint', 'release-contracts', 'test-substrate', 'ctm-unit', 'memda-unit', 'ctm-render-smoke-image', 'ctm-render-smoke-curated']) {
    assert.match(result.stdout, new RegExp(`^\\[test-gate\\] PASS {2}${phase} \\(`, 'm'), phase);
  }
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}doc-lint \(exit 1,/m, result.stdout);
  assert.match(result.stdout, /^\[test-gate\] VERDICT: FAIL \(doc-lint\)$/m, result.stdout);

  // (e) the notice is not a second verdict: the summary owns the one VERDICT line.
  assert.equal((result.stdout.match(/^\[test-gate\] VERDICT:/gm) || []).length, 1, 'exactly one VERDICT line');

  world.cleanupSafe = true;
});

test('with CTM_GATE_OVERLAP_GROUPS=0 the notice and the run record are unchanged', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  appendPhaseOverride(world, "PHASE_CMD_doc_lint='sleep 1; exit 1'");
  // The phases file is sourced by the gate before the overlap switch is resolved, so it is the
  // same seam a harness uses to stub a phase command.
  appendPhaseOverride(world, 'export CTM_GATE_OVERLAP_GROUPS=0');

  const result = await world.runGate('ac-g1-sequential', ['--fast', '--no-cache']);

  assert.equal(result.status, 1, result.stdout.slice(-2000));
  assert.match(result.stdout, EARLY_FAIL_LINE, result.stdout.slice(0, 4000));
  const runs = readRuns(world);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].failing.phase, 'doc-lint');
  assert.equal(runs[0].failing.rc, 1);
  assert.match(result.stdout, /^\[test-gate\] VERDICT: FAIL \(doc-lint\)$/m, result.stdout);

  world.cleanupSafe = true;
});

test('a passing run prints no EARLY FAIL line and writes no failing.json', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });

  const result = await world.runGate('ac-g1-clean', ['--fast', '--no-cache']);

  assert.equal(result.status, 0, result.stdout.slice(-2000));
  assert.doesNotMatch(result.stdout, /EARLY FAIL/, result.stdout);
  assert.doesNotMatch(result.stdout, /\[test-gate\] failing: /, result.stdout);
  assert.equal(readRuns(world)[0].failing, null, 'a clean run never publishes failing.json');
  assert.match(result.stdout, /^\[test-gate\] VERDICT: PASS$/m, result.stdout);

  world.cleanupSafe = true;
});
