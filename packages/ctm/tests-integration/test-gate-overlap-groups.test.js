'use strict';
// @test-inputs: ../../../tools/test-gate.sh ../../../tools/lib-test-gate-summary.sh
// Gate follow-ups: G0/G1 run concurrently with the test lanes. G0 (lint) and G1
// (release-contracts / test-substrate / create-memda-unit / shared) produce no input for the node
// lanes that follow, so `CTM_GATE_OVERLAP_GROUPS` (default ON) launches them at their build site
// and replays them later, in their canonical transcript position. This file proves the two
// properties that matter:
//
//   - with the flag ON, G0 and G1 start together and the planned (selected-owner) group is
//     already running while G0 is still running -- measured on timestamps the fake phase
//     commands write themselves;
//   - with the flag at 0 the whole transcript, and in particular the sequence of `group`
//     lines, is exactly what today's sequential gate produces.
//
// (b) drives the REAL tools/test-gate.sh in the private native-counter world. (a) drives the REAL
// launch/join/replay scheduler sliced out of tools/test-gate.sh, exactly the way
// tests/test-gate-fail-fast.test.js slices run_phase_group: a whole fixture world for a
// concurrency claim whose phase commands are all `sleep` would spend the whole file's budget on
// nothing the scheduler does not own.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeGateNativeCounterFixture } = require('../../../tests/helpers/gate-native-counter-fixture');
const { binScript } = require('@memda/shared/repo-root');

// The repo's own bin directory is found by PROBE (packages/shared/repo-root.js), never spelled: `bin/`
// here, `tools/` in the OSS export.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const GATE = binScript('test-gate.sh', __dirname, { root: REPO_ROOT });
const SUMMARY_LIB = binScript('lib-test-gate-summary.sh', __dirname, { root: REPO_ROOT });

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function appendPhaseOverride(world, line) {
  fs.appendFileSync(world.phasesFile, `\n${line}\n`);
}

/** The transcript reduced to what the flag-off comparison claims stable: the group/phase order and the verdict. */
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

function groupLines(transcript) {
  return transcript.split('\n').filter((line) => line.startsWith('[test-gate] group '));
}

// ─── the scheduler itself ─────────────────────────────────────────────────────────────

/**
 * Slice tools/test-gate.sh's overlap scheduler (`OVERLAP_LAUNCHED_GROUPS=""` .. the next top-level
 * section) into a bare `set -uo pipefail` script, with only `run_phase_member` stubbed -- every
 * byte of the launch/wait/replay logic under test is the gate's own. `body` runs after the slice
 * and owns the exit code.
 */
function runOverlapScheduler(t, body, { marksFile }) {
  const gateTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlap-primitive-'));
  t.after(() => fs.rmSync(gateTmp, { recursive: true, force: true }));

  const source = fs.readFileSync(GATE, 'utf8');
  const start = source.indexOf('OVERLAP_LAUNCHED_GROUPS=""');
  const end = source.indexOf('\n# Dependency truth first', start);
  assert.ok(start >= 0 && end > start, 'extract the real overlap scheduler from tools/test-gate.sh');

  const script = `
    set -uo pipefail
    GATE_TMP=${shQuote(gateTmp)}; SCRIPT_ROOT=/tmp
    PHASE_NAMES=(); PHASE_STATUSES=(); PHASE_SECONDS=(); PHASE_DETAILS=(); OVERALL_STATUS=0; BACKGROUND_PIDS=()
    PLAN_HAS_PHASE_OBLIGATIONS=0; GATE_RECEIPT_PROVENANCE=0; GATE_OVERLAP=1
    FAIL_FAST=0; FAIL_FAST_TRIPPED=0; FAIL_FAST_CAUSE=""; RETAIN_GATE_TMP=0
    MARK=${shQuote(marksFile)}; export MARK
    source ${shQuote(SUMMARY_LIB)}
    remove_background_pid() { :; }
    node() { :; }
    run_phase_member() {
      local name="$1" cmd="$2"
      bash -c "$cmd" > "$GATE_TMP/$name.log" 2>&1
      echo $? > "$GATE_TMP/$name.rc"
      echo 0 > "$GATE_TMP/$name.sec"
      echo fixture > "$GATE_TMP/$name.detail"
    }
    ${source.slice(start, end)}
${body}
  `;
  return spawnSync('bash', ['-c', script], { encoding: 'utf8' });
}

const stamp = (tag) => `printf '%s %s\\n' ${tag} "$(date +%s.%N)" >> "$MARK"`;

test('G0 and G1 start together, and the planned group runs while G0 is still running', (t) => {
  const marksFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlap-marks-')), 'marks.txt');
  t.after(() => fs.rmSync(path.dirname(marksFile), { recursive: true, force: true }));

  const result = runOverlapScheduler(t, `
    overlap_launch_group G0 g0a ${shQuote(`${stamp('g0a-start')}; sleep 3; ${stamp('g0a-end')}`)} g0b ${shQuote('true')}
    overlap_launch_group G1 g1a ${shQuote(`${stamp('g1-start')}; sleep 1; ${stamp('g1-end')}`)} g1b ${shQuote('true')}
    overlap_join_group G1
    overlap_launch_group planned pa ${shQuote(`${stamp('planned-start')}; sleep 1; ${stamp('planned-end')}`)} pb ${shQuote('true')}
    overlap_flush_groups G0 G1 planned
    echo "LAUNCHED=$OVERLAP_LAUNCHED_GROUPS"
    echo "REPORTED=$OVERLAP_REPORTED_GROUPS"
    TOTAL_SECONDS=0; print_gate_summary
    exit "$OVERALL_STATUS"
  `, { marksFile });

  assert.equal(result.status, 0, result.stderr);
  const marks = {};
  for (const line of fs.readFileSync(marksFile, 'utf8').split('\n')) {
    const [tag, at] = line.split(' ');
    if (tag && at) marks[tag] = Number(at);
  }
  for (const tag of ['g0a-start', 'g0a-end', 'g1-start', 'g1-end', 'planned-start', 'planned-end']) {
    assert.ok(Number.isFinite(marks[tag]), `missing timestamp ${tag}:\n${result.stdout}${result.stderr}`);
  }

  // G0 and G1 are launched in the same window: neither group waits for the other to finish.
  assert.ok(marks['g1-start'] - marks['g0a-start'] < 1, `G0/G1 must start together: ${JSON.stringify(marks)}`);
  assert.ok(marks['g1-end'] < marks['g0a-end'], 'G1 (1 s) finishes inside G0 (3 s)');

  // The planned group starts while G0 is still running -- the whole point of the change.
  assert.ok(
    marks['planned-start'] < marks['g0a-end'],
    `the planned group must start before G0 finishes: ${JSON.stringify(marks)}`,
  );

  // ... and its transcript still lands in the canonical group order.
  const groups = groupLines(result.stdout);
  assert.deepEqual(groups, [
    '[test-gate] group G0: g0a ∥ g0b',
    '[test-gate] group G1: g1a ∥ g1b',
    '[test-gate] group planned: pa ∥ pb',
  ], result.stdout);
  // Every member was replayed exactly once, in declaration order.
  assert.deepEqual(
    result.stdout.split('\n').filter((line) => line.startsWith('[test-gate] >>> ')),
    ['[test-gate] >>> g0a', '[test-gate] >>> g0b', '[test-gate] >>> g1a', '[test-gate] >>> g1b', '[test-gate] >>> pa', '[test-gate] >>> pb'],
    result.stdout,
  );
  assert.match(result.stdout, /^LAUNCHED= G0 G1 planned$/m, result.stdout);
  assert.match(result.stdout, /^REPORTED= G0 G1 planned$/m, result.stdout);

  // The summary rows land in the same canonical order (the group sections and the summary agree).
  const summaryStart = result.stdout.indexOf('[test-gate] --- summary ---');
  assert.ok(summaryStart > 0, result.stdout);
  assert.deepEqual(
    result.stdout.slice(summaryStart).split('\n')
      .map((line) => /^\[test-gate\] (PASS|FAIL|INCONCLUSIVE)\s+(\S+) \(/.exec(line))
      .filter(Boolean)
      .map((match) => `${match[1]} ${match[2]}`),
    ['PASS g0a', 'PASS g0b', 'PASS g1a', 'PASS g1b', 'PASS pa', 'PASS pb'],
    result.stdout,
  );
});

test('a group that is reported is never replayed or re-waited twice', (t) => {
  const marksFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-overlap-marks-')), 'marks.txt');
  t.after(() => fs.rmSync(path.dirname(marksFile), { recursive: true, force: true }));

  const result = runOverlapScheduler(t, `
    overlap_launch_group G0 g0a ${shQuote(`echo ran >> "$MARK"`)}
    overlap_flush_groups G0
    overlap_report_group G0
    overlap_flush_groups G0
    echo "REPORTED=$OVERLAP_REPORTED_GROUPS"
    exit "$OVERALL_STATUS"
  `, { marksFile });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readFileSync(marksFile, 'utf8').split('\n').filter(Boolean), ['ran']);
  assert.equal((result.stdout.match(/^\[test-gate\] >>> g0a$/gm) || []).length, 1, result.stdout);
  assert.equal((result.stdout.match(/^\[test-gate\] PASS {2}g0a \(/gm) || []).length, 1, result.stdout);
  assert.match(result.stdout, /^REPORTED= G0$/m, result.stdout);
});

// ─── the flag off is today's gate ─────────────────────────────────────────────────────

/**
 * The fixture world is its own HOST, not a tenant of this run: its nested gate's Node phases must
 * claim their slots from a broker INSIDE the world instead of from the reservation this test file
 * itself inherited. Nesting against that reservation starves them — the outer runner holds its whole
 * delegated pool for the life of the file, so `tools/with-test-slots.js` polls to its 120 s admission
 * budget, aborts with `TEST_RESOURCE_ADMISSION_LOGICAL_EXHAUSTED`, and the gate then reports
 * `INCONCLUSIVE` ("prior Node evidence is unknown"), which is exactly how this test failed twice in
 * 14 days (observed on a loaded host, with 1-4
 * foreign test processes). An empty string is ABSENCE to both decoders
 * (tools/test-slot-delegation.js#decodeDescriptor, tools/test-broker-context.js#inheritedContext), so the
 * nested run registers its own context and HostSlotBroker under the world's own TMPDIR — a private,
 * empty, full-capacity broker whose admission cannot be swayed by host load.
 */
function isolatedSlotEnv(world) {
  return {
    CTM_TEST_HOST_TMPDIR: world.tempRoot,
    CTM_TEST_BROKER_CONTEXT: '',
    CTM_TEST_BROKER_DIR: '',
    CTM_TEST_BROKER_PROTOCOL_VERSION: '',
    CTM_TEST_SLOT_RESERVATION: '',
  };
}

test('CTM_GATE_OVERLAP_GROUPS=0 reproduces the overlap-ON group order byte for byte', async (t) => {
  // Two worlds: the fixture's native counter bodies refuse a second execution in the same world
  // (`count === 2` throws), so each run of the gate needs its own.
  const makeWorld = () => {
    const world = makeGateNativeCounterFixture(t, { planMode: true });
    // --commit selects a plan with a real `planned` group (ctm-selected ∥ memda-selected), so the
    // comparison covers all three group kinds.
    world.writeChanges({ legacy: true });
    return world;
  };

  const onWorld = makeWorld();
  // The overlap is DEFAULT ON, so the "on" run pins the flag only to make
  // its intent explicit; the "off" run below pins 0 and compares against strict sequencing.
  appendPhaseOverride(onWorld, 'export CTM_GATE_OVERLAP_GROUPS=1');
  const on = await onWorld.runGate('overlap-on', ['--commit', '--no-cache'], isolatedSlotEnv(onWorld));
  assert.equal(on.errorCode, null, `gate could not be spawned: ${on.errorCode}`);
  assert.equal(on.status, 0, on.stdout.slice(-3000));
  const onGroups = groupLines(normalizeGateOutput(on.stdout));
  assert.ok(onGroups.length >= 3, `expected G0/G1/planned, got: ${JSON.stringify(onGroups)}`);
  // The group KINDS and their order, not a literal member list: the export layout's gate names its
  // phases differently (no oss-isolation-lint, the agent project renamed), and the member lists are
  // compared byte for byte against the flag-off run below anyway.
  assert.deepEqual(onGroups.map((line) => (line.match(/^\[test-gate\] group (\S+):/) || [])[1]), ['G0', 'G1', 'planned'], on.stdout);

  // Turn the scheduler off through the same --phases-file seam a harness uses to stub a phase.
  const offWorld = makeWorld();
  appendPhaseOverride(offWorld, 'export CTM_GATE_OVERLAP_GROUPS=0');
  const off = await offWorld.runGate('overlap-off', ['--commit', '--no-cache'], isolatedSlotEnv(offWorld));
  assert.equal(off.errorCode, null, `gate could not be spawned: ${off.errorCode}`);
  assert.equal(off.status, 0, off.stdout.slice(-3000));

  assert.deepEqual(groupLines(normalizeGateOutput(off.stdout)), onGroups, 'the flag at 0 keeps today\'s group order');
  assert.equal(normalizeGateOutput(off.stdout), normalizeGateOutput(on.stdout), 'the whole transcript is unchanged by the flag');

  onWorld.cleanupSafe = true;
  offWorld.cleanupSafe = true;
});

// ─── a missing browser is a preflight failure, and a yield is not a timeout ────────────
//
// Two silent mislabels this file pins down for the nightly browser release:
//
//   * an ABSENT Playwright cache used to fan out across every whole-file bin and report one red PER
//     CASE -- ~800 of them, indistinguishable at a glance from a wall of product regressions. The
//     browser the pinned Playwright launches is now resolved ONCE
//     (tools/test-browser-release.js#browserPreflight) and, when it is missing, the release terminates
//     with ONE coded diagnostic classified infrastructure / INCONCLUSIVE (exit 3) -- never `failed`,
//     and with ZERO per-case reds.
//   * a COOPERATIVE YIELD (a background holder SIGTERMed so a waiting verifier can run)
//     was rendered by the ONE shared formatter through the host-TIMEOUT shape, printing `NaN`/
//     `undefined` for fields a yield error does not carry. The yield now has its own diagnostic.
//
// The classification boundary is what keeps this honest: an admission-coded error is INCONCLUSIVE
// (exit 3), and anything else -- a real assertion failure -- stays a failure.

const browserCore = require('../../../tools/browser-release-core');
const { browserPreflight, runBrowserRelease, releaseOutcome } = require('../../../tools/test-browser-release');
const { isAdmissionError, ADMISSION_EXIT_CODE, formatAdmissionFailure } = require('../../../tools/test-slot-broker');
const { backgroundYieldError } = require('../../../tools/test-broker-context');

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A pinned playwright-core in a private temp project: a `browsers.json` naming the headless-shell
 * build (Playwright >= 1.49) plus the older `chromium`, and a named cache that starts EMPTY -- exactly
 * the shape the release sees on a host where `npx playwright install` was never run. Never in-tree.
 */
function writePinnedPlaywright(t, { revision = '1217' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wp51-pin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cache = path.join(root, 'cache', 'ms-playwright');
  const projectRoot = path.join(root, 'project');
  const coreDir = path.join(projectRoot, 'node_modules', 'playwright-core');
  fs.mkdirSync(coreDir, { recursive: true });
  fs.writeFileSync(path.join(coreDir, 'package.json'), JSON.stringify({ name: 'playwright-core', version: '1.49.0' }));
  fs.writeFileSync(path.join(coreDir, 'browsers.json'), JSON.stringify({
    browsers: [
      { name: 'chromium', revision: '1148', installByDefault: true },
      { name: 'chromium-headless-shell', revision, installByDefault: true },
    ],
  }));
  return { root, cache, projectRoot, directory: path.join(cache, `chromium_headless_shell-${revision}`) };
}

test('a missing browser preflights to ONE infrastructure verdict naming the path and cache', (t) => {
  const pin = writePinnedPlaywright(t);

  // The pinned browser is absent: the verdict names the directory Playwright would launch from and
  // the cache it resolves -- no throw, no per-case red, no fan-out.
  const missing = browserPreflight({ initial: { projectRoot: pin.projectRoot }, env: { PLAYWRIGHT_BROWSERS_PATH: pin.cache } });
  assert.equal(missing.checked, true, 'the real pin WAS read');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, browserCore.BROWSER_PREFLIGHT_CODE);
  assert.equal(missing.reason, browserCore.BROWSER_PREFLIGHT_REASON);
  assert.equal(missing.name, 'chromium-headless-shell', 'the headless-shell build is the one Playwright launches');
  assert.equal(missing.directory, pin.directory);
  assert.match(missing.message, new RegExp(escapeRegExp(pin.directory)), missing.message);
  assert.match(missing.message, new RegExp(escapeRegExp(pin.cache)), missing.message);

  // The coded verdict classifies as ADMISSION => INCONCLUSIVE (exit 3), never as a test failure.
  const error = browserCore.browserPreflightError(missing);
  assert.equal(isAdmissionError(error), true);
  assert.equal(ADMISSION_EXIT_CODE, 3, 'INCONCLUSIVE, not a FAIL');

  // ...and the ONE shared formatter prints exactly one line, with no timeout-shape leakage.
  const line = formatAdmissionFailure('browser-release', error);
  assert.equal(line.includes('\n'), false, line);
  assert.equal((line.match(/admission aborted/g) || []).length, 1, line);
  assert.match(line, new RegExp(escapeRegExp(pin.directory)), line);
  assert.doesNotMatch(line, /NaN|undefined/, line);

  // The SAME pin, once the browser is installed, is ok:true and names the executable -- the preflight
  // never blocks a run whose browser is present.
  const execDir = path.join(pin.directory, 'chrome-linux');
  fs.mkdirSync(execDir, { recursive: true });
  const executablePath = path.join(execDir, 'headless_shell');
  fs.writeFileSync(executablePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const present = browserPreflight({ initial: { projectRoot: pin.projectRoot }, env: { PLAYWRIGHT_BROWSERS_PATH: pin.cache } });
  assert.equal(present.ok, true, JSON.stringify(present));
  assert.equal(present.executablePath, executablePath);
});

test('a hermetic test world is skipped, never mistaken for a host without a browser', (t) => {
  // tools/lib-test-env.js#buildHermeticTestEnv points HOME/XDG_CACHE_HOME at empty per-run dirs, so the
  // Playwright cache a hermetic child resolves is ALWAYS empty -- that is the world's design, not a
  // host missing a browser. The store-and-operator integration fixtures
  // (tests-integration/browser-release-operator-process.test.js) run the real release inside exactly
  // such a world, and their specs launch no browser at all, so the preflight must report
  // `checked:false` and never block the run. The nightly (tools/nightly-gate.sh) is not hermetic.
  const pin = writePinnedPlaywright(t);
  const verdict = browserPreflight({
    initial: { projectRoot: pin.projectRoot },
    env: { CTM_TEST_HERMETIC: '1', PLAYWRIGHT_BROWSERS_PATH: pin.cache },
  });
  assert.deepEqual(verdict, {
    ok: true,
    checked: false,
    reason: 'the run is a hermetic test world whose browser cache is an empty per-run directory by design',
  });
  // runBrowserRelease only terminates when `ok === false`; an `ok:true` verdict is not a failure.
  assert.notEqual(verdict.ok, false);
});

test('runBrowserRelease terminates on a missing browser before launching a single bin', async () => {
  let executed = 0;
  const verdict = browserCore.browserPreflightVerdict({
    name: 'chromium-headless-shell',
    directory: path.join(os.tmpdir(), 'wp51-absent-cache', 'chromium_headless_shell-1217'),
    cacheDirectory: path.join(os.tmpdir(), 'wp51-absent-cache'),
  });
  assert.equal(verdict.ok, false);

  const source = {
    repoRoot: path.join(os.tmpdir(), 'wp51-release-repo'),
    projectRoot: path.join(os.tmpdir(), 'wp51-release-repo'),
    testRoot: path.join(os.tmpdir(), 'wp51-release-repo', 'tests'),
    headOid: 'a'.repeat(40),
    sourceTree: 'b'.repeat(40),
  };

  await assert.rejects(
    () => runBrowserRelease({
      env: { CTM_RENDER_SERVER_ROOT: undefined },
      reservation: { processRegistries: [] },
      inspectSource: () => source,
      preflightBrowser: () => verdict,
      execute: async () => { executed += 1; return { error: null, signal: null, code: 0 }; },
      now: () => 1000,
    }),
    (error) => isAdmissionError(error) && error.code === browserCore.BROWSER_PREFLIGHT_CODE,
    'the release must reject with the ONE coded INCONCLUSIVE error',
  );
  assert.equal(executed, 0, 'no bin may run once the preflight has failed');
});

test('a cooperative yield renders as a yield, never as a host timeout', () => {
  const yieldError = backgroundYieldError({
    tenantId: 't-nightly', phase: 'nightly-browser-release', requestId: 'r-1', ageMs: 3_200_000, capMs: 1_800_000,
  });
  assert.equal(yieldError.code, 'TEST_RESOURCE_ADMISSION_YIELDED');

  const line = formatAdmissionFailure('with-test-slots', yieldError);
  assert.match(line, /^\[with-test-slots\] cooperative yield\b/, line);
  assert.match(line, /reason background-residency-cap/, line);
  assert.match(line, /ageMs 3200000/, line);
  assert.match(line, /capMs 1800000/, line);
  assert.doesNotMatch(line, /admission expired|NaN|undefined/, line);

  // A yield is still INCONCLUSIVE (exit 3), distinct from a scenario failure.
  assert.equal(isAdmissionError(yieldError), true);
  assert.equal(ADMISSION_EXIT_CODE, 3);

  // A yield whose error carries NONE of the yield fields prints no NaN/undefined either.
  const bare = Object.assign(new Error('yielded'), { code: 'TEST_RESOURCE_ADMISSION_YIELDED' });
  const bareLine = formatAdmissionFailure('lbl', bare);
  assert.match(bareLine, /^\[lbl\] cooperative yield\b/, bareLine);
  assert.doesNotMatch(bareLine, /NaN|undefined/, bareLine);
});

test('a genuine scenario failure is still reported as a failure', () => {
  // A real red is an ordinary thrown Error (or a completed run with a failed case) -- NOT an
  // admission-coded one -- so it is never classified infrastructure and never rendered as a yield.
  assert.equal(isAdmissionError(new Error('expected 1 to equal 2')), false);
  assert.equal(
    releaseOutcome({ manifest: { complete: true, result: { failed: ['case-a'], unverified: [] } }, interruption: null, sourceChanged: false }),
    'test-failure',
  );
  const line = formatAdmissionFailure('bin-7', new Error('expected 1 to equal 2'));
  assert.doesNotMatch(line, /cooperative yield/, line);
});
