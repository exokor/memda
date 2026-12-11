'use strict';
const S = require('../state');
const fs = require('fs');
const path = require('path');
const { boolFlag } = require('../../../lib/env-flags');



// --- the scripted lint chain ----------------------------------------------------------------------

// The launcher committed at `<tree>/<bin>/lint-parallel.js` (`node ../<bin>/lint-parallel.js` from
// inside the project dir). It works out WHICH run it is from its own worktree — the merged-tree run
// works in `land-admit-<jobId>` (`train.trainDirFor`), the base check in `land-<jobId>-base`
// (`train.baseWorktreeDir`) — and reports `mode=`, `merged=`, `cwd=` and `base=` (the commit it was
// handed as `LAND_BASE`) so a case can tell which tree was linted, not merely that a lint ran.
function lintLauncher() {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const dir = process.env.LAND_SENTINEL_DIR || '';",
    "let mode = 'pass';",
    "try { mode = fs.readFileSync(path.join(dir, 'lint-mode'), 'utf8').trim(); } catch (error) { /* expected: no mode file means green */ }",
    'const cwd = process.cwd();',
    "const merged = /land-admit-/.test(cwd);",
    "fs.appendFileSync(path.join(dir, 'lints.log'), 'mode=' + mode + ' merged=' + merged + ' cwd=' + cwd + ' base=' + (process.env.LAND_BASE || '') + '\\n');",
    // the failure is CONTENT, not which worktree it runs in — the launcher FAILs iff the
    // tree it lints carries `lint/broken.marker`, and prints that file's bytes as its violation line. So
    // exactly one member can introduce the identity, and the prefix scan's answer is checkable by hand.
    "if (mode === 'marker') {",
    "  const marker = path.join(cwd, 'lint', 'broken.marker');",
    "  if (fs.existsSync(marker)) {",
    "    process.stdout.write('  - ctm-lint: ' + fs.readFileSync(marker, 'utf8').trim() + '\\n');",
    '    process.exit(1);',
    '  }',
    "  process.stdout.write('[lint-parallel] PASS\\n');",
    '  process.exit(0);',
    '}',
    // a lint that never finishes. It has already logged its invocation, so a case can tell
    // "the runner killed it" from "the runner never spawned it".
    "if (mode === 'timeout') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 600000); }",
    "if (mode === 'fail-new' && merged) { process.stdout.write('  - ctm-lint: a violation the merged tree added\\n'); process.exit(1); }",
    "if (mode === 'fail-base') { process.stdout.write('  - ctm-lint: main is already red\\n'); process.exit(1); }",
    "process.stdout.write('[lint-parallel] PASS\\n');",
    '',
  ].join('\n');
}

// A scratch world whose BASE carries the lint chain at the layout-derived paths, with `.ctm.json`'s gate
// pointed at `gateRun` (the shared sentinel by default). `admission` writes the switch into the same
// base commit, so the runner's policy read sees it from every checkout; `lintTimeoutMs` sets
// `triage.lintTimeoutMs` there too (needs a bound short enough to wait for) and, since
// queue-followups gave admission its own bound, `triage.admissionLintTimeoutMs` as well.
function mkMergeWorld({ gateRun, admission, batch, lintTimeoutMs } = {}) {
  const world = S.mkWorld({ gateRun, batch });
  if (admission || lintTimeoutMs) {
    const file = path.join(world.repo, '.ctm.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (admission) config.landing.admission = admission;
    if (lintTimeoutMs) config.landing.triage = { ...(config.landing.triage || {}), lintTimeoutMs, admissionLintTimeoutMs: lintTimeoutMs };
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  }
  for (const [name, content] of Object.entries({
    [`${S.CTM_DIR}/${S.LINT_CHAIN}`]: `${JSON.stringify({ scripts: [] }, null, 2)}\n`,
    [`${S.BIN_DIR}/lint-parallel.js`]: lintLauncher(),
  })) {
    fs.mkdirSync(path.dirname(path.join(world.repo, name)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, name), content);
  }
  S.runOk(world.repo, ['add', '-A']);
  S.runOk(world.repo, ['commit', '-qm', 'fixture: the lint chain the admission runs']);
  world.base = S.runOk(world.repo, ['rev-parse', 'main']).trim();
  world.lintMode = (mode) => fs.writeFileSync(path.join(world.sentinelDir, 'lint-mode'), `${mode}\n`);
  world.lintMode('pass');
  return world;
}

// A gate that FAILS, in the shape the identity parser reads (`[test-gate] failing: phase=…`), so the
// verifier's FAIL row has an identity to carry.
function failingGate() {
  const dir = S.mkTmp('landing-merge-gate-');
  const file = path.join(dir, 'gate.sh');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# fixture gate — never this repository’s own suite.',
    'count="$LAND_SENTINEL_DIR/gate-count"',
    'n=$(cat "$count" 2>/dev/null || echo 0)',
    "printf '%s\\n' \"$((n + 1))\" > \"$count\"",
    "printf 'job=%s train=%s base=%s tip=%s gate=%s\\n' \"$LAND_JOB\" \"$LAND_TRAIN\" \"$LAND_BASE\" \"$LAND_TIP\" \"$((n + 1))\" >> \"$LAND_SENTINEL_DIR/gates.log\"",
    "printf '[test-gate] >>> ctm-tests\\n'",
    "printf '[test-gate] failing: phase=ctm-tests rc=1\\n'",
    'exit 1',
    '',
  ].join('\n'));
  return file;
}

// --- readers --------------------------------------------------------------------------------------

function targetTip(world) {
  return S.runOk(world.repo, ['rev-parse', 'main']).trim();
}

function refOrNull(world, ref) {
  // A ref that may not exist, so `runOk` cannot be used: the same sanitized env every other child in
  // this file gets (`tools/git-test-env.js` switches the host's system/global config off).
  const res = S.spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], {
    cwd: world.repo,
    env: S.sanitizedGitEnv({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }),
    encoding: 'utf8',
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

function validatedTip(world) {
  return refOrNull(world, 'refs/landing/validated/main');
}

function gateRows(world) {
  return S.readSentinel(world, 'gates.log').split('\n').filter(Boolean).map(S.gateFields);
}

// fix: the verifier run's id is `verify-<target>-<tip12>`, not `verify-<target>` — a
// run is identified by the tip it gates, so two runs can never share a worktree dir or a log file.
function verifierRunId(tip) {
  return `verify-main-${String(tip).slice(0, 12)}`;
}

// The gate runs charged to ONE job. A job's OWN gate is `job=<id>`: the admission runs no gate FOR a
// member, and the ONE verifier is its own job (`verify-<target>-<tip12>`, `verifierRunId`).
function jobGateRows(world, id) {
  return gateRows(world).filter((row) => row.job === id);
}

// the ADMISSION runs the landing gate itself now, on the train commit, as a synthetic
// run of its own — `admit-tests-<trainId>` (`lib/landing/merge-first.js` `admitTestsJobId`), exactly as
// the verifier's run is `verify-<target>-<tip12>`. Neither is a gate charged to a member or to a batch,
// so every reader that asks "did a gate run for this job / for this batch" excludes them explicitly, and
// a case that counts gate rows says WHICH kind of run it is counting. (See `verifierRows` for the other.)
function admitTestRows(world) {
  return gateRows(world).filter((row) => row.job.startsWith('admit-tests-'));
}

// The verifier's runs — the second synthetic identity. `gateRows(world).length === N` no longer reads as
// "N verifier runs": with on it also counts the admissions' own combination runs.
function verifierRows(world) {
  return gateRows(world).filter((row) => row.job.startsWith('verify-main-'));
}

// switch (`lib/landing/merge-first.js` `testsEnabled`: `boolFlag('LAND_MERGE_FIRST_TESTS', true)`),
// read through the SAME parser the runner reads it with. This file runs in BOTH worlds — the brief
// exports the flag off as well — so the cases that OBSERVE the admission's combination pass ask this
// rather than pinning a value. (The cases whose subject is the VERIFIER run in the golden world on
// purpose: see `LAND_MERGE_FIRST_TESTS: '0'` in init/01.js.)
function admissionTestsEnabled() {
  return boolFlag('LAND_MERGE_FIRST_TESTS', true);
}

function lintRows(world) {
  return S.readSentinel(world, 'lints.log').split('\n').filter(Boolean).map((line) => {
    const fields = {};
    for (const part of line.split(' ')) {
      const equals = part.indexOf('=');
      if (equals > 0) fields[part.slice(0, equals)] = part.slice(equals + 1);
    }
    return fields;
  });
}

function metricRows(world, event) {
  return S.metricLines(world).filter((row) => row.event === event);
}

// ================================================================================================
// the culprit over LANDED commits
// ================================================================================================

// A test file the world commits, plus the launcher `train.launcherFor` routes it to
// (`node bin/run-test-suite.js tests/toy.test.js`, run inside the project). The launcher FAILs only
// when `<project>/tests/broken.marker` is in its own worktree, so the failure is introduced by exactly
// the member that commits the marker — which is what makes the prefix scan's answer checkable by hand —
// and every run is recorded so the cost of the search can be counted rather than trusted.
function toyTestLauncher() {
  return [
    "'use strict';",
    "const fs = require('fs');",
    "const path = require('path');",
    "const dir = process.env.LAND_SENTINEL_DIR || '';",
    "if (dir) fs.appendFileSync(path.join(dir, 'test-runs.log'), 'cwd=' + process.cwd() + '\\n');",
    "if (fs.existsSync(path.join(process.cwd(), 'tests', 'broken.marker'))) {",
    "  process.stdout.write('[test-suite] FAILED (1 file(s)):\\n  - tests/toy.test.js\\n');",
    '  process.exit(1);',
    '}',
    "process.stdout.write('[test-suite] PASS\\n');",
    '',
  ].join('\n');
}

// The verifier's gate: a FAIL whose log names a TEST FILE (`[test-suite] FAILED (N file(s)):`), which
// is the identity the post-merge scan can re-run. `[test-gate] >>> ctm-tests` is what makes the block
// top-level in the parser, exactly as tools/test-gate.sh prints it.
function identityGate() {
  const dir = S.mkTmp('landing-merge-culprit-gate-');
  const file = path.join(dir, 'gate.sh');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    '# fixture gate — never this repository’s own suite.',
    'count="$LAND_SENTINEL_DIR/gate-count"',
    'n=$(cat "$count" 2>/dev/null || echo 0)',
    "printf '%s\\n' \"$((n + 1))\" > \"$count\"",
    "printf 'job=%s train=%s base=%s tip=%s gate=%s\\n' \"$LAND_JOB\" \"$LAND_TRAIN\" \"$LAND_BASE\" \"$LAND_TIP\" \"$((n + 1))\" >> \"$LAND_SENTINEL_DIR/gates.log\"",
    "printf '[test-gate] >>> ctm-tests\\n'",
    "printf '[test-suite] FAILED (1 file(s)):\\n'",
    "printf '  - tests/toy.test.js\\n'",
    "printf '[test-gate] failing: phase=ctm-tests rc=1\\n'",
    'exit 1',
    '',
  ].join('\n'));
  return file;
}

// The world's own test file and its launcher, committed on main BEFORE the members branch: every
// prefix tree the scan builds carries them, so the failure can only come from a member's own commit.
function commitToyTest(world) {
  for (const [name, content] of Object.entries({
    [`${S.CTM_DIR}/tests/toy.test.js`]: "'use strict';\n", // never executed: the launcher is scripted
    [`${S.CTM_DIR}/${S.CTM_BIN}/run-test-suite.js`]: toyTestLauncher(),
  })) {
    fs.mkdirSync(path.dirname(path.join(world.repo, name)), { recursive: true });
    fs.writeFileSync(path.join(world.repo, name), content);
  }
  S.runOk(world.repo, ['add', '-A']);
  S.runOk(world.repo, ['commit', '-qm', 'fixture: the toy test and its launcher']);
}

function testRuns(world) {
  return S.readSentinel(world, 'test-runs.log').split('\n').filter(Boolean);
}

// ================================================================================================
// the validated push fence
// ================================================================================================

// The merge-first world, plus a real bare "origin" and a publish policy — so `land sync` is driven as
// the verb the fleet runs, against a remote that only exists in this scratch directory.
function mkPublishWorld({ admission, gateRun } = {}) {
  const world = mkMergeWorld({ admission, gateRun });
  const originDir = path.join(world.dir, 'origin.git');
  S.runOk(world.dir, ['init', '-q', '--bare', originDir]);
  S.runOk(world.repo, ['remote', 'add', 'origin', originDir]);
  const file = path.join(world.repo, '.ctm.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.landing.publish = { remote: 'origin', branch: 'main', auto: true, maxRetrains: 1 };
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  S.runOk(world.repo, ['add', '-A']);
  S.runOk(world.repo, ['commit', '-qm', 'fixture: publish policy']);
  S.runOk(world.repo, ['push', '-q', 'origin', 'main']);
  world.originDir = originDir;
  return world;
}

function originTip(world) {
  return S.runOk(world.originDir, ['rev-parse', 'main']).trim();
}

// ================================================================================================
// ================================================================================================

// ONE gate script whose CONTENT changes between runs: `.ctm.json` is committed, so pointing the world
// at a different command would move the tip the run is about. The script is rewritten in place instead.
function scriptedGate() {
  const dir = S.mkTmp('landing-merge-run-log-');
  const file = path.join(dir, 'gate.sh');
  return {
    file,
    write: (lines) => fs.writeFileSync(file, ['#!/bin/sh', '# fixture gate — never this repository’s own suite.', ...lines, ''].join('\n')),
  };
}

// What `tools/test-gate.sh` prints for one failing phase: the phase header, the test row the identity
// parser reads as a `test`, and the `failing:` line it reads as a `phase`.
function failBlock(phase, file) {
  return [
    `printf '[test-gate] >>> ${phase}\\n'`,
    "printf '[test-suite] FAILED (1 file(s)):\\n'",
    `printf '  - ${file}\\n'`,
    `printf '[test-gate] failing: phase=${phase} rc=1\\n'`,
    'exit 1',
  ];
}

// ================================================================================================
// ================================================================================================

// The fixture and share: a world whose MAIN already carries the ONE test the gate names
// (`identityGate`), so every identity a verifier run reports is red at V too — main's debt, not the
// tip's — with the fence one commit behind the tip. `fence` is V, `tip` is the commit the run gates.
function redMainWorld() {
  const world = mkMergeWorld({ gateRun: `/bin/sh ${identityGate()}` });
  commitToyTest(world);
  fs.writeFileSync(path.join(world.repo, `${S.CTM_DIR}/tests/broken.marker`), 'broken\n');
  S.runOk(world.repo, ['add', '-A']);
  S.runOk(world.repo, ['commit', '-qm', 'main: already red on the toy test']);
  const fence = S.runOk(world.repo, ['rev-parse', 'main']).trim();
  const tip = S.advanceTarget(world, 'other.txt', 'moved\n', 'main: somebody else landed');
  S.runOk(world.repo, ['update-ref', 'refs/landing/validated/main', fence]);
  return { world, fence, tip };
}

// The ONE verifier row a `run --once` produces, waited for rather than assumed: the runner starts the
// run asynchronously and awaits it before it exits, so the row is on disk when the process is gone.
async function verifyRows(world, count = 1) {
  return S.waitUntil(() => {
    const rows = metricRows(world, 'verify');
    return rows.length >= count ? rows : null;
  }, 30000, `${count} verifier row(s)`);
}

// Quarantine first: a FAIL-advance (`advance_no_new`) still owes the red a
// quarantine, so the run settles the debt and the quarantine job it enqueues lands onto the tip the gate
// gated. V then stands on that quarantine commit -- one commit above the gated tip, whose only parent is
// that tip -- or on the tip itself when no quarantine landed. Returns the commit the fence must hold.
function fenceAfterDebt(world, tip) {
  const validated = validatedTip(world);
  if (validated === tip) return tip;
  const [parents, subject] = S.runOk(world.repo, ['log', '-1', '--format=%P%n%s', validated]).trim().split('\n');
  return parents === tip && /^land: quarantine /.test(subject) ? validated : tip;
}

// The ONE debt settle row a FAIL-advance writes: the red is quarantined, nobody is blamed.
function debtQuarantineRows(world) {
  return metricRows(world, 'verify_culprit').filter((row) => row.action === 'quarantine' && row.culpritJobId === null);
}

// ================================================================================================
//  — the tree-keyed lint cache, ONE train per draw, and "a timeout is
// inconclusive, never a verdict"
// ================================================================================================

// The requeue a case can observe: `queue.requeueHalf` writes one metric row per member carrying the
// REASON it went back on the queue (`to: 'queued'`), which is where `lint_inconclusive` is visible.
function requeueRows(world, jobId) {
  return S.metricLines(world).filter((row) => row.jobId === jobId && row.from === 'in_progress' && row.to === 'queued');
}

// The world: unproven head `u`, proved branch `f`, target left where the proof was taken (the proved tip is a fast-forward of main, so the fast path covers it), window of 2.
function pairWorld() {
  const world = mkMergeWorld({ batch: { max: 8, waitSeconds: 0 } });
  S.seedWindow(world, 2);
  const u = S.branchWith(world.repo, 'u', 'u.txt', 'u\n');
  const f = S.branchWith(world.repo, 'f', 'f.txt', 'f\n');
  S.recordProofFor(world, f, `${f}^`);
  return {
    world,
    unproven: S.seedJob(world, { branch: 'u', tip: u, atMs: Date.now() - 60000 }),
    proved: S.seedJob(world, { branch: 'f', tip: f, atMs: Date.now() - 59000 }),
  };
}
exports.lintLauncher = lintLauncher;
exports.mkMergeWorld = mkMergeWorld;
exports.failingGate = failingGate;
exports.targetTip = targetTip;
exports.refOrNull = refOrNull;
exports.validatedTip = validatedTip;
exports.gateRows = gateRows;
exports.verifierRunId = verifierRunId;
exports.jobGateRows = jobGateRows;
exports.admitTestRows = admitTestRows;
exports.verifierRows = verifierRows;
exports.admissionTestsEnabled = admissionTestsEnabled;
exports.lintRows = lintRows;
exports.metricRows = metricRows;
exports.toyTestLauncher = toyTestLauncher;
exports.identityGate = identityGate;
exports.commitToyTest = commitToyTest;
exports.testRuns = testRuns;
exports.mkPublishWorld = mkPublishWorld;
exports.originTip = originTip;
exports.scriptedGate = scriptedGate;
exports.failBlock = failBlock;
exports.redMainWorld = redMainWorld;
exports.verifyRows = verifyRows;
exports.fenceAfterDebt = fenceAfterDebt;
exports.debtQuarantineRows = debtQuarantineRows;
exports.requeueRows = requeueRows;
exports.pairWorld = pairWorld;
