'use strict';
// @test-inputs: ../tools/test-gate.sh ../tools/lib-test-gate-summary.sh
// `tools/test-gate.sh --fail-fast`
// stops at the first phase whose TERMINAL status is a real FAIL (rc ∉ {0,3}),
// kills that group's still-running siblings, and records every later group's
// phases NOT-RUN. Default OFF, CLI-only: the developer commit hook keeps the
// full failure inventory.
//
// These cases drive the REAL tools/test-gate.sh inside
// tests/helpers/gate-native-counter-fixture.js's private Git world (the same
// world tests-integration/test-gate-selection-out.test.js uses): non-node
// phases are stubbed through --phases-file, node phases run for real. Nothing
// here touches this checkout's own gate, its queue, or ports 3456/3457.
//
// The fixture world's group shapes under `--fast --no-cache` are
//   G0 = doc-lint ∥ ctm-lint ∥ memda-lint ∥ oss-isolation-lint
//   G1 = release-contracts ∥ test-substrate ∥ create-memda-unit ∥ shared
//   G2 = ctm-unit ∥ memda-unit
//   then the two render lanes (one-member groups).
// G0 is therefore the group a phase-level fail-fast cut is driven from, and
// G1/G2/render are "every later group".
//
// Two cases slice run_phase_group itself out of tools/test-gate.sh instead (the
// extraction tests-integration/test-gate-summary.test.js uses): the one-member
// branch and the no-receipt member are single-condition branches that a whole
// fixture world would cover for ~11 s of this file's 60 s unit-tier budget.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { makeGateNativeCounterFixture } = require('../tests/helpers/gate-native-counter-fixture');
const { waitFor } = require('../tools/wait-for');
const { binScript } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');

const CTM_DIR = projectDirs(path.resolve(__dirname, '..')).ctm;

const GATE = binScript('test-gate.sh', __dirname);
const SUMMARY_LIB = binScript('lib-test-gate-summary.sh', __dirname);

// POSIX single-quoting, used where a generated bash script embeds a path (the
// fixture hands out its own world.shQuote; this file needs one for the
// primitive harness below, which has no world).
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// How long each stubbed G0 sibling sleeps, in whole seconds. It is the single
// source of that duration (markerSleeper) and of the cut-time bound below.
const SIBLING_SLEEP_SECONDS = 60;

// The gate must cut in well under the time the killed siblings would have
// slept. The bound is a FRACTION of that sleep, never a fixed number of seconds:
// a gate that failed to cut has to wait the sleepers out, so 3/4 of their sleep
// still proves the cut, while a loaded host -- which inflates the gate's own
// spawn/poll/kill overhead but not a sleeper's wall time -- cannot break it. The
// former absolute 15 s bound did exactly that: on a loaded host the cut outran the bound
// and failed a test whose whole point is that the cut is faster than waiting.
const FAIL_FAST_WALL_BUDGET_MS = (SIBLING_SLEEP_SECONDS * 1000 * 3) / 4;

// A long-running sibling that keeps a MARKER in its own argv. `bash -c "sleep 60"`
// is exec-optimised into a bare `sleep`, which drops the marker, so the command
// carries a second statement (the no-leaked-process case's probe greps the marker).
// pgrep flag that lists full command lines: procps (Linux) -l prints only the
// process name, while BSD/macOS -l prints the arguments; procps spells that -a.
const PGREP_LIST = process.platform === 'darwin' ? '-fl' : '-fa';

function markerSleeper(marker) {
  return `sleep ${SIBLING_SLEEP_SECONDS}; : ${marker}`;
}

// The fixture sources --phases-file LAST, so a later PHASE_CMD_<phase> assignment
// replaces that phase's command (the same seam
// tests-integration/test-gate-selection-out.test.js uses).
function appendPhaseOverride(world, line) {
  fs.appendFileSync(world.phasesFile, `\n${line}\n`);
}

const failFastReason = (cause) => `fail-fast after ${cause} FAILED`;

// The gate's transcript reduced to what is claimed stable run to run: which
// group/phase ran, in which order, with which outcome, and the one verdict line.
// Wall/cpu/host numbers, temp paths and stage timings are dropped.
// `split-check` joined G0 with the split-section guard (tools/test-gate.sh:4654-4656): on a
// non-commit run it is a member whenever the tree carries tools/split-section.js, which the
// fixture copies wholesale, so it is part of the golden and of the cut's sibling set.
// `oss-isolation-lint` is G0's last member since the isolation ratchet joined the gate
// (tools/test-gate.sh:2277-2285); the fixture stubs it like the other lint phases, so it
// appears here as the stub's own PASS row and nothing else about the transcript changed.
// The gate adds it only when its own tree carries the ratchet script, and the fixture copies
// tools/ wholesale; a tree without that script has no such member and the phase never runs,
// so the golden and the cut case follow the same condition the gate reads.
const HAS_OSS_ISOLATION = fs.existsSync(binScript('export.js', __dirname));
const G0_RUNNING_SIBLINGS = ['ctm-lint', 'memda-lint', 'split-check', ...(HAS_OSS_ISOLATION ? ['oss-isolation-lint'] : [])];
const withoutOssIsolation = (lines) => (HAS_OSS_ISOLATION ? lines : lines
  .filter((line) => !/^\[test-gate\] (>>>|PASS) oss-isolation-lint$/.test(line))
  .map((line) => line.replace(' ∥ oss-isolation-lint', '')));
const NO_FLAG_GOLDEN = withoutOssIsolation([
  '[test-gate] group G0: doc-lint ∥ ctm-lint ∥ memda-lint ∥ split-check ∥ oss-isolation-lint',
  '[test-gate] >>> doc-lint',
  '[test-gate] PASS doc-lint',
  '[test-gate] >>> ctm-lint',
  '[test-gate] PASS ctm-lint',
  '[test-gate] >>> memda-lint',
  '[test-gate] PASS memda-lint',
  '[test-gate] >>> split-check',
  '[test-gate] PASS split-check',
  '[test-gate] >>> oss-isolation-lint',
  '[test-gate] PASS oss-isolation-lint',
  '[test-gate] group G1: release-contracts ∥ test-substrate ∥ create-memda-unit ∥ shared',
  '[test-gate] >>> release-contracts',
  '[test-gate] PASS release-contracts',
  '[test-gate] >>> test-substrate',
  '[test-gate] PASS test-substrate',
  '[test-gate] >>> create-memda-unit',
  '[test-gate] PASS create-memda-unit',
  '[test-gate] >>> shared',
  '[test-gate] PASS shared',
  '[test-gate] group G2: ctm-unit ∥ memda-unit',
  '[test-gate] >>> ctm-unit',
  '[test-gate] PASS ctm-unit',
  '[test-gate] >>> memda-unit',
  '[test-gate] PASS memda-unit',
  '[test-gate] >>> ctm-render-smoke-image',
  '[test-gate] PASS ctm-render-smoke-image',
  '[test-gate] >>> ctm-render-smoke-curated',
  '[test-gate] PASS ctm-render-smoke-curated',
  '[test-gate] --- summary ---',
  '[test-gate] PASS doc-lint',
  '[test-gate] PASS ctm-lint',
  '[test-gate] PASS memda-lint',
  '[test-gate] PASS split-check',
  '[test-gate] PASS oss-isolation-lint',
  '[test-gate] PASS release-contracts',
  '[test-gate] PASS test-substrate',
  '[test-gate] PASS create-memda-unit',
  '[test-gate] PASS shared',
  '[test-gate] PASS ctm-unit',
  '[test-gate] PASS memda-unit',
  '[test-gate] PASS ctm-render-smoke-image',
  '[test-gate] PASS ctm-render-smoke-curated',
  '[test-gate] total: <wall>',
  '[test-gate] VERDICT: PASS',
]).join('\n');

// Captured from tools/test-gate.sh on this same fixture before fail-fast existed; the only
// normalisation is the phase-detail parenthesis,
// which carries host/cpu samples this fixture's own machine varies.
function normalizeGateOutput(stdout) {
  const lines = [];
  for (const line of stdout.split('\n')) {
    const verdict = /^\[test-gate\] (PASS|FAIL|INCONCLUSIVE)\s+(\S+) \(/.exec(line);
    if (verdict) {
      lines.push(`[test-gate] ${verdict[1]} ${verdict[2]}`);
      continue;
    }
    if (/^\[test-gate\] (>>> |group |--- summary ---|VERDICT: )/.test(line)) {
      lines.push(line);
      continue;
    }
    if (/^\[test-gate\] total: /.test(line)) lines.push('[test-gate] total: <wall>');
  }
  return lines.join('\n');
}

// "phase <name> was recorded NOT-RUN with this reason" -- the shared
// report_phase_not_run record (tools/lib-test-gate-summary.sh), which is what
// makes a cut phase INCONCLUSIVE rather than a FAIL.
function notRunReason(stdout, name) {
  const pattern = new RegExp(`^\\[test-infra\\] producer-result-missing phase=${name} wait-status=NOT-RUN test-verdict=UNKNOWN reason=(.*)$`, 'm');
  const match = pattern.exec(stdout);
  return match ? match[1] : null;
}

test('--fail-fast cuts at the first terminal FAIL, kills the siblings, records the rest NOT-RUN', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  // G0 member A fails a second in; every OTHER G0 member would sleep a minute, so the cut's
  // "stopping N running phase(s)" count is G0's own shape rather than a race with a phase that
  // finishes inside the poll loop's first pass. `split-check` and `oss-isolation-lint` joined G0
  // (tools/test-gate.sh:4654-4656), so both are sleeper-stubbed here like the two G0 lint
  // members beside them: an unstubbed `split-check` really runs, and on a loaded host it is still
  // running when doc-lint exits, which flips the count below from 2 to 3.
  appendPhaseOverride(world, "PHASE_CMD_doc_lint='sleep 1; exit 1'");
  appendPhaseOverride(world, `PHASE_CMD_ctm_lint=${world.shQuote(markerSleeper('fail-fast-sibling-b'))}`);
  appendPhaseOverride(world, `PHASE_CMD_memda_lint=${world.shQuote(markerSleeper('fail-fast-sibling-c'))}`);
  appendPhaseOverride(world, `PHASE_CMD_oss_isolation_lint=${world.shQuote(markerSleeper('fail-fast-sibling-d'))}`);
  appendPhaseOverride(world, `PHASE_CMD_split_check=${world.shQuote(markerSleeper('fail-fast-sibling-e'))}`);

  const started = Date.now();
  const result = await world.runGate('fail-fast-cut', ['--fast', '--no-cache', '--fail-fast']);
  const elapsed = Date.now() - started;

  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.ok(result.joined, 'the gate process must be joined (no signal, integer status)');
  assert.equal(result.status, 1, `--fail-fast run must exit 1:\n${result.stdout.slice(-2000)}`);
  assert.ok(elapsed < FAIL_FAST_WALL_BUDGET_MS, `the gate must cut fast, took ${elapsed} ms`);

  // The cut names itself once, and only the still-running siblings are stopped: G0's members
  // after doc-lint's FAIL are the sleeper-stubbed siblings (ctm-lint, memda-lint, split-check),
  // plus oss-isolation-lint in a tree that carries the export script.
  assert.match(
    result.stdout,
    new RegExp(`\\[test-gate\\] fail-fast: doc-lint FAILED; stopping ${G0_RUNNING_SIBLINGS.length} running phase\\(s\\)`),
    result.stdout.slice(-3000),
  );
  // The phase that actually failed keeps its FAIL row.
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}doc-lint \(exit 1, /m, result.stdout);

  // The killed siblings are NOT-RUN, never rc-143 FAILs.
  for (const sibling of G0_RUNNING_SIBLINGS) {
    assert.equal(notRunReason(result.stdout, sibling), failFastReason('doc-lint'), result.stdout.slice(-3000));
    assert.doesNotMatch(result.stdout, new RegExp(`^\\[test-gate\\] FAIL {2}${sibling} \\(`, 'm'));
  }

  // Every later group's phases are recorded not-run with the same reason, and
  // none of them ran.
  const laterPhases = [
    'release-contracts', 'test-substrate', 'create-memda-unit', 'shared',
    'ctm-unit', 'memda-unit', 'ctm-render-smoke-image', 'ctm-render-smoke-curated',
  ];
  for (const phase of laterPhases) {
    assert.equal(notRunReason(result.stdout, phase), failFastReason('doc-lint'), `${phase}:\n${result.stdout.slice(-3000)}`);
  }
  assert.equal(world.readCounter('rootRelease'), 0, 'a skipped node phase must not run');
  assert.equal(world.readCounter('ctmUnit'), 0, 'a skipped node phase must not run');
  assert.equal(world.readCounter('sharedUnit'), 0, 'a skipped node phase must not run');

  // The verdict is still the ordinary FAIL of the phase that failed.
  assert.match(result.stdout, /^\[test-gate\] VERDICT: FAIL \(doc-lint/m, result.stdout);

  world.cleanupSafe = true;
});

// This covers the rule the gate follows phase-wise ("the gate stops at
// the first phase whose TERMINAL status is FAIL"). The gate's one-member groups
// -- the render lanes and context-budget -- have no sibling to kill, but their
// FAIL must still cut every later group, so the one-member branch carries the
// same predicate. This drives the REAL run_phase_group primitive, sliced out of
// tools/test-gate.sh exactly the way tests-integration/test-gate-summary.test.js
// slices it: a whole fixture world for a branch this small would spend a fifth
// of this file's unit-tier wall budget on nothing.
//
// `run_phase_member` is the only thing stubbed; everything the cut itself is
// made of (the poll loop, the trip predicate, the guard helper) is the bytes
// under test. `body` is appended after the primitive and owns the exit code.
function runPhaseGroupPrimitive(t, memberStub, body) {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fail-fast-primitive-'));
  t.after(() => fs.rmSync(gateTmp, { recursive: true, force: true }));

  const source = fs.readFileSync(GATE, 'utf8');
  const start = source.indexOf('remove_background_pid()');
  const end = source.indexOf('\n# One-member groups stay readable', start);
  assert.ok(start >= 0 && end > start, 'extract the real run_phase_group primitive');

  const script = `
    set -uo pipefail
    GATE_TMP=${shQuote(gateTmp)}; SCRIPT_ROOT=/tmp
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=(); OVERALL_STATUS=0; BACKGROUND_PIDS=()
    FAIL_FAST=1; FAIL_FAST_TRIPPED=0; FAIL_FAST_CAUSE=""
    source ${shQuote(SUMMARY_LIB)}
    run_phase_member() {
${memberStub}
    }
    stop_progress_observer() { return 0; }
    node() { :; }
    ${source.slice(start, end)}
${body}
  `;
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  result.out = `${result.stdout}${result.stderr}`;
  return result;
}

const SINGLETON_MEMBER_STUB = `      echo 0 > "$GATE_TMP/$1.sec"; echo fixture > "$GATE_TMP/$1.detail"
      case "$1" in ctm-render-smoke-image) echo 1 ;; *) echo 0 ;; esac > "$GATE_TMP/$1.rc"`;

// A phase command can be far larger than one argv slot allows. A wide
// `<project>-selected` selection embeds every chosen test file in the command, and Linux caps a
// SINGLE argv string at MAX_ARG_STRLEN (128 KiB), so run_phase_member handing the whole command to
// `bash -c "$cmd"` (and, through the signal witness's own argv, to /usr/bin/perl) failed execve
// with E2BIG: `... /usr/bin/perl: Argument list too long`, exit 126, a bogus phase FAIL.
//
// `run_phase_member` is sliced out of tools/test-gate.sh exactly the way run_phase_group is above;
// only its boundary helpers (the host sample, the lint/quarantine probes, the failing-run marker)
// are stubbed, so the exec transport itself is the bytes under test. The oversize command never
// travels through THIS harness's own argv: it is written to a file the sliced script reads, so the
// harness script stays small (the same reason the fix writes the command to $GATE_TMP/<name>.cmd.sh).
function runPhaseMemberPrimitive(t, name, cmd, mode = 'buffered') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-phase-member-primitive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const gateTmp = path.join(dir, 'gate-tmp');
  const root = path.join(dir, 'root');
  fs.mkdirSync(gateTmp);
  fs.mkdirSync(root);
  const cmdFile = path.join(dir, 'cmd.txt');
  fs.writeFileSync(cmdFile, cmd);

  const source = fs.readFileSync(GATE, 'utf8');
  const start = source.indexOf('run_phase_member() {');
  const end = source.indexOf('\n# run_phase_group "', start);
  assert.ok(start >= 0 && end > start, 'extract the real run_phase_member primitive');

  const script = `
    set -uo pipefail
    GATE_TMP=${shQuote(gateTmp)}; SCRIPT_ROOT=${shQuote(path.join(__dirname, '..'))}; ROOT=${shQuote(root)}
    UNAME_S="$(uname -s)"; SECONDS=0
    SIGNAL_WITNESS_AVAILABLE=0; GATE_SELECTION_OUT=""
    PLAN_HAS_PHASE_OBLIGATIONS=0; GATE_RECEIPT_PROVENANCE=0
    host_sample_field() { echo "?"; }
    is_required_lint_phase() { return 1; }
    is_lint_phase() { case "\${1:-}" in *-lint|privacy) return 0 ;; esac; return 1; }
    phase_log_step() { :; }
    phase_cpu_seconds() { echo "?"; }
    phase_cores() { echo "?"; }
    gate_mark_failing() { :; }
    ${source.slice(start, end)}
    cmd="$(cat ${shQuote(cmdFile)})"
    run_phase_member ${shQuote(name)} "$cmd" ${shQuote(mode)}
  `;
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  const rcPath = path.join(gateTmp, `${name}.rc`);
  const logPath = path.join(gateTmp, `${name}.log`);
  const cmdPath = path.join(gateTmp, `${name}.cmd.sh`);
  return {
    status: result.status,
    stderr: result.stderr,
    rc: fs.existsSync(rcPath) ? fs.readFileSync(rcPath, 'utf8').trim() : null,
    log: fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '',
    cmdBytes: fs.existsSync(cmdPath) ? fs.statSync(cmdPath).size : 0,
  };
}

test('a phase command over MAX_ARG_STRLEN runs (exit 0), and a failing one keeps its exit code', (t) => {
  const padding = 'x'.repeat(220 * 1024);
  const passCmd = `printf '%s\\n' OVERLONG_PHASE_OK # ${padding}`;
  const failCmd = `exit 7 # ${padding}`;
  assert.ok(Buffer.byteLength(passCmd) > 128 * 1024, 'the fixture command must exceed MAX_ARG_STRLEN (128 KiB)');

  // Control (Linux): the pre-fix transport -- the whole command as ONE `bash -c` argv string --
  // cannot even execve once it passes MAX_ARG_STRLEN. This is the exact failure the fix removes;
  // the cap is Linux-specific, so the control is asserted only here.
  if (process.platform === 'linux') {
    const direct = spawnSync('/bin/bash', ['-c', passCmd], { encoding: 'utf8' });
    assert.equal(direct.error && direct.error.code, 'E2BIG', `a single oversize argv string must fail execve (status ${direct.status})`);
  }

  const pass = runPhaseMemberPrimitive(t, 'oversize-pass', passCmd);
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(pass.rc, '0', `a >200 KB phase command must run and pass:\n${pass.log}`);
  assert.equal(pass.cmdBytes, Buffer.byteLength(passCmd), 'the whole command must reach the child script, untruncated');
  assert.match(pass.log, /^OVERLONG_PHASE_OK$/m, `the phase command must actually execute:\n${pass.log}`);

  const fail = runPhaseMemberPrimitive(t, 'oversize-fail', failCmd);
  assert.equal(fail.status, 0, fail.stderr);
  assert.equal(fail.rc, '7', 'a failing oversize phase command must report its real exit code, not 126');
  assert.equal(fail.cmdBytes, Buffer.byteLength(failCmd), 'the failing command must reach the child script untruncated');
});

test('fail-fast (one-member group): a singleton FAIL trips the cut, and the next group is recorded not-run', (t) => {
  const result = runPhaseGroupPrimitive(t, SINGLETON_MEMBER_STUB, `
    run_phase_group ctm-render-smoke-image ctm-render-smoke-image ignored
    echo "TRIPPED=$FAIL_FAST_TRIPPED CAUSE=$FAIL_FAST_CAUSE"
    if [ "$FAIL_FAST_TRIPPED" -eq 1 ]; then
      fail_fast_skip_group ctm-render-smoke-curated ignored
    else
      run_phase_group ctm-render-smoke-curated ctm-render-smoke-curated ignored
    fi
    TOTAL_SECONDS=0; print_gate_summary
    exit "$OVERALL_STATUS"
  `);
  const out = result.out;

  // The one-member branch names the cut with k = 0 and keeps the FAIL row.
  assert.match(result.stdout, /^\[test-gate\] fail-fast: ctm-render-smoke-image FAILED; stopping 0 running phase\(s\)/m, out);
  assert.match(result.stdout, /^\[test-gate\] FAIL {2}ctm-render-smoke-image \(exit 1, /m, out);
  assert.match(result.stdout, /^TRIPPED=1 CAUSE=ctm-render-smoke-image$/m, out);

  // The next group call site takes the guard: its phase is NOT-RUN with the same
  // reason and never runs, and the verdict is the ordinary FAIL of the phase
  // that tripped (never a second FAIL row for a phase that had no verdict).
  assert.equal(notRunReason(result.stdout, 'ctm-render-smoke-curated'), failFastReason('ctm-render-smoke-image'), out);
  assert.doesNotMatch(result.stdout, /^\[test-gate\] PASS {2}ctm-render-smoke-curated/m, out);
  assert.match(result.stdout, /^\[test-gate\] VERDICT: FAIL \(ctm-render-smoke-image/m, out);
  assert.equal(result.status, 1, out);
});

// This is about a phase's TERMINAL status, not about "the member stopped". A
// member that dies before run_phase_member writes its receipt (SIGKILL, a
// crashed subshell, the OS losing it) has no rc file: report_phase_result reads
// that as "producer result missing" -> INCONCLUSIVE, so it must NOT be named as
// the phase that failed and must NOT cut the run. Without the `""` arm of the
// trip predicate the poll loop would call that member's absence a FAIL and stop
// the gate on an infrastructure hiccup.
test('a member that dies without writing its receipt is INCONCLUSIVE and does not trip the cut', (t) => {
  const result = runPhaseGroupPrimitive(t, `      echo 0 > "$GATE_TMP/$1.sec"; echo fixture > "$GATE_TMP/$1.detail"
      [ "$1" = dying-member ] && return 0
      echo 0 > "$GATE_TMP/$1.rc"`, `
    run_phase_group G0 healthy ignored dying-member ignored
    echo "TRIPPED=$FAIL_FAST_TRIPPED CAUSE=$FAIL_FAST_CAUSE"
    TOTAL_SECONDS=0; print_gate_summary
    exit "$OVERALL_STATUS"
  `);
  const out = result.out;

  assert.match(result.stdout, /^\[test-gate\] PASS {2}healthy \(/m, out);
  assert.match(result.stdout, /^\[test-infra\] producer-result-missing phase=dying-member .*rc=MISSING/m, out);
  assert.match(result.stdout, /^\[test-gate\] INCONCLUSIVE {2}dying-member \(/m, out);
  assert.match(result.stdout, /^TRIPPED=0 CAUSE=$/m, out);
  assert.doesNotMatch(result.stdout, /fail-fast:/, out);
  assert.equal(result.status, 3, out);
});

test('an INCONCLUSIVE phase (rc 3) does not trip fail-fast; later groups run', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  appendPhaseOverride(world, "PHASE_CMD_doc_lint='exit 3'");
  // rc 3 never trips, so this sibling runs to its own end (a short sleep keeps
  // the case honest about "the group finished" without paying a minute for it).
  appendPhaseOverride(world, "PHASE_CMD_ctm_lint='sleep 1'");

  const result = await world.runGate('inconclusive-no-cut', ['--fast', '--no-cache', '--fail-fast']);

  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.equal(result.status, 3, `an admission abort must stay INCONCLUSIVE:\n${result.stdout.slice(-2000)}`);
  assert.doesNotMatch(result.stdout, /fail-fast:/, 'rc 3 is never a terminal FAIL');
  assert.match(result.stdout, /^\[test-gate\] VERDICT: INCONCLUSIVE \(doc-lint\)/m, result.stdout);

  // The group's other members and every later group ran for real.
  for (const phase of ['ctm-lint', 'release-contracts', 'shared', 'ctm-unit', 'memda-unit']) {
    assert.match(result.stdout, new RegExp(`^\\[test-gate\\] PASS {2}${phase} \\(`, 'm'), phase);
  }
  assert.equal(world.readCounter('rootRelease'), 1);
  assert.equal(world.readCounter('ctmUnit'), 1);
  assert.equal(world.readCounter('sharedUnit'), 1);

  world.cleanupSafe = true;
});

test('without --fail-fast the summary and exit code are unchanged (golden diff)', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });

  const result = await world.runGate('golden-no-flag', ['--fast', '--no-cache']);

  assert.equal(result.errorCode, null, `gate could not be spawned: ${result.errorCode}`);
  assert.equal(result.status, 0, result.stdout.slice(-2000));
  assert.equal(normalizeGateOutput(result.stdout), NO_FLAG_GOLDEN, 'the flag-free run must be byte-identical to the pre-change gate');

  world.cleanupSafe = true;
});

test('no killed sibling process survives the gate exit', async (t) => {
  const world = makeGateNativeCounterFixture(t, { planMode: true });
  const marker = `failfast-leak-${process.pid}-${Date.now()}`;
  appendPhaseOverride(world, "PHASE_CMD_doc_lint='sleep 1; exit 1'");
  appendPhaseOverride(world, `PHASE_CMD_ctm_lint=${world.shQuote(markerSleeper(marker))}`);

  const result = await world.runGate('no-leaked-process', ['--fast', '--no-cache', '--fail-fast']);
  assert.equal(result.status, 1, result.stdout.slice(-2000));

  // The marker is carried by the phase's own process (see markerSleeper), so a
  // survivor -- of either the killed sibling or the gate's teardown -- is found
  // here. pgrep exits 1 with no output when nothing matches.
  //
  // Bounded wait, not a single probe: under host load the phase's signal-witness.pl wrapper
  // had received the group SIGTERM but was still exiting when the gate returned, so one
  // immediate pgrep saw it, though it was gone moments later. A wrapper that exits
  // within LEAK_GRACE_MS of the gate is not a survivor. A real leak is the un-killed
  // `sleep 60` (markerSleeper) and its wrapper, which outlive the grace by 50 s, so the
  // assertion still catches it.
  const LEAK_GRACE_MS = 10_000;
  let survivors = '';
  await waitFor(() => {
    survivors = spawnSync('pgrep', [PGREP_LIST, marker], { encoding: 'utf8' }).stdout.trim();
    return survivors === '';
  }, { timeoutMs: LEAK_GRACE_MS, intervalMs: 100, label: 'every killed sibling exits after the gate' })
    .catch(() => { /* expected: the grace ran out; the assertion below names every survivor */ });
  assert.equal(survivors, '', `a killed sibling survived the gate by more than ${LEAK_GRACE_MS} ms:\n${survivors}`);
  // The same probe sees a live marker process, so an empty result above is not
  // an artefact of pgrep never matching this command shape (bash -c keeps the
  // command string that carries the marker as its argv, exactly as the phase's
  // shell does). The control is spawned by this process, so no ancestor of
  // pgrep carries the marker and only the sleeper itself can match.
  // The control runs in its OWN process group and teardown kills the whole group:
  // bash forks `sleep` (the second statement defeats exec), so SIGKILL to the bash
  // pid alone orphaned a `sleep 60` that outlived this file.
  const sleeper = spawn('/bin/bash', ['-c', markerSleeper(marker)], { stdio: 'ignore', detached: true });
  t.after(() => {
    try { process.kill(-sleeper.pid, 'SIGKILL'); } catch (error) { if (error?.code !== 'ESRCH') throw error; }
  });
  const control = spawnSync('pgrep', [PGREP_LIST, marker], { encoding: 'utf8' });
  assert.match(control.stdout, new RegExp(`^${sleeper.pid} .*${marker}`, 'm'), `the leak probe must be able to see a live sleeper (pid ${sleeper.pid}):\n${control.stdout}${control.stderr}`);

  world.cleanupSafe = true;
});

// `report_host_preconditions` latches a run whose tests skipped on a degraded host
// to rc 3 (INCONCLUSIVE), and never downgrades a real FAIL. `print_gate_summary` calls it
// immediately before the terminal verdict, so the printed verdict reflects it.
//
// The harness is the same `source tools/lib-test-gate-summary.sh` in a plain `bash -c` the
// run_phase_group primitive above uses: the function only reads $GATE_TMP / $OVERALL_STATUS
// and appends to $INCONCLUSIVE_REASONS.
function runHostPreconditionSummary({ record = null, emptyDir = false, overall = 0 } = {}) {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-host-precondition-summary-'));
  const dir = path.join(gateTmp, 'host-preconditions');
  if (record || emptyDir) {
    fs.mkdirSync(dir, { recursive: true });
    if (record) fs.writeFileSync(path.join(dir, 'abc123.json'), JSON.stringify(record));
  }

  const script = `
    set -uo pipefail
    GATE_TMP=${shQuote(gateTmp)}
    OVERALL_STATUS=${overall}
    INCONCLUSIVE_REASONS=""
    source ${shQuote(SUMMARY_LIB)}
    report_host_preconditions
    echo "STATUS=$OVERALL_STATUS"
    echo "REASONS=$INCONCLUSIVE_REASONS"
  `;
  const result = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  fs.rmSync(gateTmp, { recursive: true, force: true });
  result.out = `${result.stdout}${result.stderr}`;
  return result;
}

const ONE_RECORD = { file: `${CTM_DIR}/tests-integration/watch-worker.test.js`, test: 'still delivering', precondition: 'fsevents', probe: { verdict: 'degraded', attempts: [{ deliveredMs: null }] }, at: 0 };

test('a precondition record with no FAIL latches the run to 3 and prints the INCONCLUSIVE line', (t) => {
  const result = runHostPreconditionSummary({ record: ONE_RECORD, overall: 0 });
  const out = result.out;

  assert.equal(result.status, 0, out); // bash -c exits with the last echo's status
  assert.match(out, /^STATUS=3$/m, out);
  assert.match(out, /^REASONS= host-precondition$/m, out);
  assert.match(result.stdout, /^\[test-gate\] INCONCLUSIVE {2}host-precondition fsevents degraded: 1 test\(s\) not judged \(packages\/ctm\/tests-integration\/watch-worker\.test\.js:still delivering\); remedy: sudo kill -TERM \$\(pgrep -x fseventsd\)$/m, out);
  assert.doesNotMatch(result.stdout, /VERDICT/, 'the verdict line belongs to print_gate_summary, not to this function');
});

test('a precondition record beside a real FAIL never downgrades it', (t) => {
  const result = runHostPreconditionSummary({ record: ONE_RECORD, overall: 1 });

  assert.match(result.out, /^STATUS=1$/m, result.out);
  // The line is still printed -- it is evidence, not a verdict -- but the code stays 1.
  assert.match(result.stdout, /^\[test-gate\] INCONCLUSIVE {2}host-precondition fsevents degraded: 1 test\(s\)/m, result.out);
});

test('no host-preconditions dir (and an empty one) leaves the status alone', (t) => {
  const missing = runHostPreconditionSummary({ overall: 0 });
  assert.match(missing.out, /^STATUS=0$/m, missing.out);
  assert.match(missing.out, /^REASONS=$/m, missing.out);
  assert.doesNotMatch(missing.stdout, /host-precondition/, missing.out);

  const empty = runHostPreconditionSummary({ emptyDir: true, overall: 0 });
  assert.match(empty.out, /^STATUS=0$/m, empty.out);
  assert.doesNotMatch(empty.stdout, /host-precondition/, empty.out);
});
