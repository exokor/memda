'use strict';
// @test-inputs: ../tools/gate-run-record.js ../tools/gate-base-red.js ../packages/ctm/lib/landing/failure-identity.js
// The lint-flow measurement: the ADDITIVE fields the run record needs to answer
// "which branch, which failures, and did base-red tolerance excuse them" -- and the `report`
// subcommand that reads them back. The producer contract itself (exclusive first-failing wins,
// symlink refusal, retention) lives in tests/gate-run-record.test.js; this file is only the new
// surface, driven the way tools/test-gate.sh drives it: through the CLI, against a temp
// XDG_STATE_HOME, so nothing here reads or writes this checkout's own run root.
//
// Identities, baseRed/phaseSeconds, old records, the report.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const record = require('../tools/gate-run-record.js');
const baseRed = require('../tools/gate-base-red.js');
// The bin directory and the project directories come from the tree's own resolvers (packages/shared/repo-root.js
// binScript(); tools/lib-repo-layout.js projectDirs()), never from a spelled layout name: the tools ->
// memda-oss export renames tools/ to tools/ and moves the CTM project to packages/ctm/
// (tools/layout-literal-lint.js, tools/repo-root-join-lint.js). CTM_DIR is therefore the layout
// table's own answer without this file naming the directory at all.
const { binScript } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout.js');
// A fixture repo must not run this host's git config or inherit a leaked GIT_DIR (tools/git-test-env.js
// header: a fixture `git` must never run against the real repository).
const { sanitizedGitEnv } = require('../tools/git-test-env.js');

const RECORD_CLI = binScript('gate-run-record.js', __dirname);
const BASE_RED_CLI = binScript('gate-base-red.js', __dirname);
const GATE_SCRIPT = binScript('test-gate.sh', __dirname);
const CTM_DIR = projectDirs().ctm;

// The record stores the landing module's own identity key -- `${kind}\0${phase}\0${key}`
// (lib/landing/failure-identity.js identityKey(); tools/gate-base-red.js prints the same key with its
// NUL shown as `\0`). Pinned here on purpose: the key IS the record's wire format, so a change to it
// should have to change this test.
const recordKey = (kind, phase, key) => [kind, phase, key].join('\u0000');

// A FICTIONAL lint command's argv, used only as fixture text: written into a log line below and
// read back out of the identity the record stores. Built from ONE literal here and read everywhere
// else, rather than re-typing the same `../tools/<script>` text at each call site -- the oss export's
// generic path-literal rewriter can decide to touch one textual occurrence of a path-shaped token
// and leave an otherwise-identical second occurrence elsewhere in the file alone, which would make a
// fixture's written text and its expected-identity text disagree even though neither one is this
// test's own subject (the subject is only that whatever text appears in the log comes back out
// unchanged). Going through one function closes that gap: there is only one textual occurrence left
// for any rewriter to act on, so the write side and the read side can never end up with two different
// values.
function lintCmd(name) {
  return `node ../bin/${name}`;
}

let tempRoot = '';
let originalStateHome;
// The isolation is set HERE, never at module top level, and restored in after().
test.before(() => {
  originalStateHome = process.env.XDG_STATE_HOME;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-run-record-fields-'));
  process.env.XDG_STATE_HOME = path.join(tempRoot, 'state');
});
test.after(() => {
  if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = originalStateHome;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

// One private state dir per test that needs a store of its own, so a test's fixture runs can never
// change another test's counts. `runRoot()` is the module's own resolver (never a literal layout).
function stateDir(name) {
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runsRootOf(dir) {
  return record.runRoot({ env: { XDG_STATE_HOME: dir } });
}

function runCli(cli, args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

function writeFixture(file, lines) {
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

// The gate's own transcript shape: `[test-gate] >>> <phase>` (tools/test-gate.sh) sets the phase a
// lint row belongs to, the lint prints one `[lint-parallel] FAIL <cmd> (<N>ms)` row at column 0,
// and the phase's own verdict line closes the block. failure-identity.js parses exactly this.
function lintLog(file, { rows }) {
  return writeFixture(file, [
    '[test-gate] >>> ctm-lint',
    ...rows,
    '[test-gate] FAIL  ctm-lint (exit 1, 12s wall)',
  ]);
}

// A function lifted out of tools/test-gate.sh by the same rule
// packages/ctm/tests-integration/gate-base-red.test.js uses on tools/pre-commit-hook.sh: from
// its `name() {` line to the first `}` in column 0. The bytes under test are the gate's own.
function gateFunctionSource(name) {
  const lines = fs.readFileSync(GATE_SCRIPT, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith(`${name}() {`));
  assert.ok(start >= 0, `${name}() must be defined in tools/test-gate.sh`);
  const end = lines.indexOf('}', start);
  assert.ok(end > start, `${name}() must close at column 0`);
  return lines.slice(start, end + 1).join('\n');
}

function git(dir, args) {
  return execFileSync('git', args, { cwd: dir, env: sanitizedGitEnv(), encoding: 'utf8' }).trim();
}

// A throwaway checkout of `dir`: one empty commit, then either on `branch` or detached at that
// commit (the two shapes the gate meets: the developer's worktree, and the hook's snapshot).
function fixtureCheckout(dir, { branch = '', detach = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'fixture@example.test']);
  git(dir, ['config', 'user.name', 'fixture']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', 'fixture']);
  if (branch) git(dir, ['checkout', '-q', '-b', branch]);
  if (detach) git(dir, ['checkout', '-q', '--detach']);
  return dir;
}

// The gate's own two steps, in order: the originating worktree off the broker context, then the
// branch off that worktree (falling through to $ROOT). Run in bash with the gate's own bytes, so
// the precedence asserted below is the gate's, not a re-implementation of it.
function gateBranchChain({ root, brokerContext = null }) {
  const script = [
    'set -uo pipefail',
    `ROOT=${JSON.stringify(root)}`,
    brokerContext === null ? 'unset CTM_TEST_BROKER_CONTEXT' : `CTM_TEST_BROKER_CONTEXT=${JSON.stringify(JSON.stringify(brokerContext))}`,
    gateFunctionSource('gate_run_origin_worktree'),
    gateFunctionSource('gate_run_branch'),
    'ORIGIN="$(gate_run_origin_worktree)"',
    'BRANCH="$(gate_run_branch "$ORIGIN")"',
    `printf '%s\\n%s\\n' "$ORIGIN" "$BRANCH"`,
  ].join('\n');
  const res = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const [origin, branch] = res.stdout.split('\n');
  return { origin, branch };
}

// --- failing.json names the identities the phase log holds ------------------------------

test('failing.json stores the lint identities of the phase log, with their first lines', () => {
  const dir = stateDir('case-a');
  const log = lintLog(path.join(dir, 'ctm-lint.log'), {
    rows: [
      `[lint-parallel] FAIL ${lintCmd('x-lint.js')} (12ms)`,
      '  - public/index.html: 40168 lines exceeds its freeze 40167',
      `[lint-parallel] FAIL ${lintCmd('y-lint.js')} (3ms)`,
      '  - lib/a.js: 11 lines exceeds its freeze 10',
    ],
  });

  const started = runCli(RECORD_CLI, ['start', '--mode', 'commit', '--pid', '1'], { XDG_STATE_HOME: dir });
  assert.equal(started.status, 0, started.stderr);
  const { runId, runDir } = JSON.parse(started.stdout);

  const failing = runCli(RECORD_CLI, [
    'failing', '--run-dir', runDir, '--run-id', runId, '--phase', 'ctm-lint', '--rc', '1', '--log', log,
  ], { XDG_STATE_HOME: dir });
  assert.equal(failing.status, 0, failing.stderr);
  assert.deepEqual(JSON.parse(failing.stdout), { written: true });

  const written = JSON.parse(fs.readFileSync(path.join(runDir, 'failing.json'), 'utf8'));
  const xKey = recordKey('lint', 'ctm-lint', lintCmd('x-lint.js'));
  const yKey = recordKey('lint', 'ctm-lint', lintCmd('y-lint.js'));
  assert.deepEqual(written.identities, [xKey, yKey]);
  assert.deepEqual(written.firstLines[xKey], ['public/index.html: 40168 lines exceeds its freeze 40167']);
  assert.deepEqual(written.firstLines[yKey], ['lib/a.js: 11 lines exceeds its freeze 10']);
 // A test identity has no violation rows of its own: the row's own text is what is stored.
  const testLog = writeFixture(path.join(dir, 'ctm-unit.log'), [
    '[test-gate] >>> ctm-unit',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests/alpha.test.js: terminal attempt failed',
  ]);
  const second = runCli(RECORD_CLI, [
    'start', '--mode', 'commit', '--pid', '1',
  ], { XDG_STATE_HOME: dir });
  const secondRun = JSON.parse(second.stdout);
  assert.equal(runCli(RECORD_CLI, [
    'failing', '--run-dir', secondRun.runDir, '--run-id', secondRun.runId, '--phase', 'ctm-unit', '--rc', '1', '--log', testLog,
  ], { XDG_STATE_HOME: dir }).status, 0);
  const testRecord = JSON.parse(fs.readFileSync(path.join(secondRun.runDir, 'failing.json'), 'utf8'));
  const testKey = testRecord.identities[0];
  assert.equal(testKey, recordKey('test', 'ctm-unit', `${CTM_DIR}/tests/alpha.test.js`));
  assert.deepEqual(testRecord.firstLines[testKey], ['terminal attempt failed']);
});

test('the phase log tools/test-gate.sh passes (no `>>>` header) names the lint command', () => {
 // tools/test-gate.sh runs each phase as `bash -c "$cmd" > "$GATE_TMP/$name.log" 2>&1`, so the log
 // the `failing` call points at holds the command's OWN bytes and no phase header. The phase is
 // therefore known from failing.json.phase (the surface gate_mark_failing passes), and
 // failure-identity.js names the lint row's command instead of guessing a project directory for a
 // phase it never saw -- the identity below is exactly what it mints for that input.
  const dir = stateDir('case-a-phase-log');
  const log = writeFixture(path.join(dir, 'ctm-lint.log'), [
    `[lint-parallel] FAIL ${lintCmd('x-lint.js')} (12ms)`,
    '  - public/index.html: 40168 lines exceeds its freeze 40167',
    '[lint-parallel] 44 scripts, 1 failed, wall 20ms',
  ]);
  const started = JSON.parse(runCli(RECORD_CLI, ['start', '--mode', 'commit', '--pid', '1'], { XDG_STATE_HOME: dir }).stdout);
  assert.equal(runCli(RECORD_CLI, [
    'failing', '--run-dir', started.runDir, '--run-id', started.runId, '--phase', 'ctm-lint', '--rc', '1', '--log', log,
  ], { XDG_STATE_HOME: dir }).status, 0);

  const written = JSON.parse(fs.readFileSync(path.join(started.runDir, 'failing.json'), 'utf8'));
  assert.equal(written.phase, 'ctm-lint');
  const key = recordKey('phase', '', lintCmd('x-lint.js'));
  assert.deepEqual(written.identities, [key]);
 // That identity carries no `detail` of its own (failure-identity.js only fills it for a LINT
 // identity, which needs an enclosing phase), so the fallback is the row's own text line: the
 // command. The violation lines are not lost -- they are what gate-base-red.js re-runs against the
 // base tree from the gate log it rebuilds itself.
  assert.deepEqual(written.firstLines[key], [lintCmd('x-lint.js')]);
});

// --- the branch: the ORIGINATING checkout's, never the snapshot's detached HEAD ------------------

test('branch: a broker context on `feature-x` records feature-x while $ROOT is a detached snapshot', () => {
  const origin = fixtureCheckout(path.join(tempRoot, 'origin-wt'), { branch: 'feature-x' });
  const snapshot = fixtureCheckout(path.join(tempRoot, 'snapshot-wt'), { detach: true });
 // The fixture really is the shape the hook produces: a detached snapshot, whose own
 // `rev-parse --abbrev-ref HEAD` is the literal HEAD.
  assert.equal(git(snapshot, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
  assert.equal(git(origin, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feature-x');

  const dated = gateBranchChain({ root: snapshot, brokerContext: { originWorktree: origin } });
  assert.equal(dated.origin, origin);
  assert.equal(dated.branch, 'feature-x');
 // ...and a literal HEAD is passed as EMPTY, so a detached ORIGIN names no branch rather than a
 // branch called HEAD (the snapshot it falls through to is detached too).
  const detachedOrigin = fixtureCheckout(path.join(tempRoot, 'origin-detached'), { detach: true });
  assert.equal(gateBranchChain({ root: snapshot, brokerContext: { originWorktree: detachedOrigin } }).branch, '');
 // A direct invocation (no broker context: box gate, /ctm-dev, a terminal) is the tree under test.
  assert.equal(gateBranchChain({ root: snapshot }).branch, '');
  assert.equal(gateBranchChain({ root: origin }).branch, 'feature-x');
 // A context whose worktree is gone is advisory: empty, never a throw and never a wrong name.
  assert.equal(gateBranchChain({ root: snapshot, brokerContext: { originWorktree: path.join(tempRoot, 'gone') } }).branch, '');

 // The value the gate computed is what the RECORD names (`branch` → started.json.branch; the empty
 // string is the record's null).
  const dir = stateDir('branch');
  const recorded = JSON.parse(runCli(RECORD_CLI, [
    'start', '--mode', 'commit', '--pid', '1', '--branch', dated.branch, '--worktree', dated.origin,
  ], { XDG_STATE_HOME: dir }).stdout);
  const started = JSON.parse(fs.readFileSync(path.join(recorded.runDir, 'started.json'), 'utf8'));
  assert.equal(started.branch, 'feature-x');
  assert.equal(started.worktree, origin);

  const bare = JSON.parse(runCli(RECORD_CLI, [
    'start', '--mode', 'commit', '--pid', '1', '--branch', gateBranchChain({ root: snapshot }).branch,
  ], { XDG_STATE_HOME: dir }).stdout);
  assert.equal(JSON.parse(fs.readFileSync(path.join(bare.runDir, 'started.json'), 'utf8')).branch, null);
});

test('at most 20 identities, 5 lines each, 300 characters per line', () => {
  const dir = stateDir('case-a-caps');
  const long = 'x'.repeat(400);
  const rows = [];
  for (let index = 0; index < 25; index += 1) {
    rows.push(`[lint-parallel] FAIL ${lintCmd(`lint-${index}.js`)} (1ms)`);
    for (let line = 0; line < 8; line += 1) rows.push(`  - violation-${index}-${line}.js: ${long}`);
  }
  const log = lintLog(path.join(dir, 'ctm-lint.log'), { rows });

  const started = JSON.parse(runCli(RECORD_CLI, ['start', '--mode', 'commit', '--pid', '1'], { XDG_STATE_HOME: dir }).stdout);
  assert.equal(runCli(RECORD_CLI, [
    'failing', '--run-dir', started.runDir, '--run-id', started.runId, '--phase', 'ctm-lint', '--rc', '1', '--log', log,
  ], { XDG_STATE_HOME: dir }).status, 0);

  const written = JSON.parse(fs.readFileSync(path.join(started.runDir, 'failing.json'), 'utf8'));
  assert.equal(written.identities.length, record.IDENTITY_MAX);
  assert.equal(written.identities.length, 20);
  for (const key of written.identities) {
    const lines = written.firstLines[key];
    assert.equal(lines.length, record.DETAIL_LINES_MAX);
    assert.equal(lines.length, 5);
    for (const line of lines) assert.equal(line.length, record.DETAIL_LINE_CHARS);
  }
 // The first 20 in log order, dropped by identity key: the 25th command is never stored.
  assert.equal(written.identities.includes(recordKey('lint', 'ctm-lint', lintCmd('lint-24.js'))), false);
});

test('an unreadable log stores no identities and still publishes the record, advisory line first', () => {
  const dir = stateDir('case-a-unreadable');
  const started = JSON.parse(runCli(RECORD_CLI, ['start', '--mode', 'commit', '--pid', '1'], { XDG_STATE_HOME: dir }).stdout);
  const missing = path.join(dir, 'never-written.log');

  const failing = runCli(RECORD_CLI, [
    'failing', '--run-dir', started.runDir, '--run-id', started.runId, '--phase', 'ctm-lint', '--rc', '1', '--log', missing,
  ], { XDG_STATE_HOME: dir });
  assert.equal(failing.status, 0, failing.stderr);
  assert.deepEqual(JSON.parse(failing.stdout), { written: true });
  assert.match(failing.stderr, /^\[test-gate\] run-record: \S+$/m);
  const written = JSON.parse(fs.readFileSync(path.join(started.runDir, 'failing.json'), 'utf8'));
  assert.deepEqual(written.identities, []);
  assert.deepEqual(written.firstLines, {});
});

// --- completed.json says whether base-red tolerance applied -----------------------------

test('finish stores the base-red decision and the phase seconds from their files', () => {
  const dir = stateDir('case-b');
  const tolerate = writeFixture(path.join(dir, 'base-red.json'), ['{"tolerated":["k"],"untolerated":[],"reason":null}']);
  const refuse = writeFixture(path.join(dir, 'base-red-refused.json'), ['{"tolerated":["k"],"untolerated":["j"],"reason":"unattributed"}']);
  const seconds = writeFixture(path.join(dir, 'phase-seconds.json'), ['{"ctm-lint":12,"ctm-unit":34.5,"junk":"nope"}']);

  const tolerated = JSON.parse(runCli(RECORD_CLI, ['start', '--mode', 'commit', '--pid', '1'], { XDG_STATE_HOME: dir }).stdout);
  assert.equal(runCli(RECORD_CLI, [
    'finish', '--run-dir', tolerated.runDir, '--run-id', tolerated.runId, '--exit', '0', '--verdict', 'PASS',
    '--base-red-json', tolerate, '--phase-seconds-json', seconds,
  ], { XDG_STATE_HOME: dir }).status, 0);
  const completed = JSON.parse(fs.readFileSync(path.join(tolerated.runDir, 'completed.json'), 'utf8'));
  assert.deepEqual(completed.baseRed, { tolerated: ['k'], untolerated: [], reason: null });
  assert.equal(completed.baseRed.reason, null);
 // A non-numeric entry is not a measurement and is dropped, never coerced.
  assert.deepEqual(completed.phaseSeconds, { 'ctm-lint': 12, 'ctm-unit': 34.5 });

  const refused = JSON.parse(runCli(RECORD_CLI, ['start', '--mode', 'commit', '--pid', '1'], { XDG_STATE_HOME: dir }).stdout);
  assert.equal(runCli(RECORD_CLI, [
    'finish', '--run-dir', refused.runDir, '--run-id', refused.runId, '--exit', '1', '--verdict', 'FAIL',
    '--base-red-json', refuse,
  ], { XDG_STATE_HOME: dir }).status, 0);
  const refusedRecord = JSON.parse(fs.readFileSync(path.join(refused.runDir, 'completed.json'), 'utf8'));
  assert.deepEqual(refusedRecord.baseRed, { tolerated: ['k'], untolerated: ['j'], reason: 'unattributed' });
 // No --phase-seconds-json at all: an empty object, never null and never a throw.
  assert.deepEqual(refusedRecord.phaseSeconds, {});
});

test('a missing or unparseable side file stores null / {} rather than failing the record', () => {
  const dir = stateDir('case-b-bad');
  const unparseable = writeFixture(path.join(dir, 'broken.json'), ['{not json']);
  const started = JSON.parse(runCli(RECORD_CLI, ['start', '--mode', 'commit', '--pid', '1'], { XDG_STATE_HOME: dir }).stdout);
  const finished = runCli(RECORD_CLI, [
    'finish', '--run-dir', started.runDir, '--run-id', started.runId, '--exit', '1', '--verdict', 'FAIL',
    '--base-red-json', unparseable, '--phase-seconds-json', path.join(dir, 'absent.json'),
  ], { XDG_STATE_HOME: dir });
  assert.equal(finished.status, 0, finished.stderr);
  const completed = JSON.parse(fs.readFileSync(path.join(started.runDir, 'completed.json'), 'utf8'));
  assert.equal(completed.baseRed, null);
  assert.deepEqual(completed.phaseSeconds, {});
});

test('the tool’s own outcome codes ARE the record’s reason vocabulary (--json-out)', () => {
 // The mapping, read both ways: the pure function, and the real tool driven end to end. Both
 // hermetic refusals (INCONCLUSIVE-only, and a FAIL phase that named no identity) decide BEFORE
 // any landing-store or base-tree read, so no repository fixture is needed to reach them.
  assert.deepEqual(baseRed.outcomeRecord({ tolerated: [{ identityKey: 'k', evidence: 'base-lint' }], untolerated: [], reason: null }), {
    tolerated: ['k'], untolerated: [], reason: null,
  });
  assert.deepEqual(baseRed.outcomeRecord({ tolerated: [], untolerated: ['j'], reason: 'not_tolerated' }), {
    tolerated: [], untolerated: ['j'], reason: 'not_tolerated',
  });
  assert.deepEqual(baseRed.outcomeRecord({ tolerated: [], untolerated: [], unattributed: ['ctm-lint'], reason: 'unattributed' }), {
    tolerated: [], untolerated: [], reason: 'unattributed',
  });
  assert.deepEqual(baseRed.outcomeRecord({ tolerated: [], untolerated: [], reason: 'inconclusive' }), {
    tolerated: [], untolerated: [], reason: 'inconclusive',
  });

  const dir = stateDir('case-b-mapping');
  const inconclusiveLog = writeFixture(path.join(dir, 'inconclusive.log'), [
    '[test-gate] INCONCLUSIVE  ctm-unit (no test failed: admission expired, infrastructure failed, or run budget exhausted, 5s wall, 1 cpu-s)',
    '[test-gate] VERDICT: INCONCLUSIVE (ctm-unit)',
  ]);
  const unattributedLog = writeFixture(path.join(dir, 'unattributed.log'), [
    '[test-gate] FAIL  ctm-lint (exit 1, 12s wall)',
  ]);
  for (const [name, log, reason] of [
    ['inconclusive', inconclusiveLog, 'inconclusive'],
    ['unattributed', unattributedLog, 'unattributed'],
  ]) {
    const out = path.join(dir, `${name}.json`);
    const res = runCli(BASE_RED_CLI, [
      '--log', log, '--plan-base', 'a'.repeat(40), '--repo', dir, '--landing-root', dir, '--json-out', out,
    ], { CTM_GATE_BASE_RED_TOLERANCE: '1' });
    assert.equal(res.status, 1, res.stderr);
    assert.equal(res.stdout, '', 'a refusal prints nothing on stdout');
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { tolerated: [], untolerated: [], reason });
  }
});

// --- A record written before this change still reads ------------------------------------

test('a record with only the old fields reads back as null / [] / {}', () => {
  const dir = stateDir('case-c');
  const runId = 'a'.repeat(32);
  const runDir = path.join(runsRootOf(dir), runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'started.json'), `${JSON.stringify({
    schemaVersion: 1, runId, mode: 'commit', ownerSessionId: '', pid: 1, startedAtMs: Date.parse('2026-03-01T00:00:00Z'), gateTmp: '',
  })}\n`);
  fs.writeFileSync(path.join(runDir, 'failing.json'), `${JSON.stringify({
    schemaVersion: 1, runId, phase: 'ctm-lint', rc: 1, atMs: 1, logPath: '',
  })}\n`);
  fs.writeFileSync(path.join(runDir, 'completed.json'), `${JSON.stringify({
    schemaVersion: 1, runId, exitCode: 1, verdict: 'FAIL', reasons: ['ctm-lint'], finishedAtMs: 2,
  })}\n`);

  const run = record.readRun({ runDir });
  assert.equal(run.started.branch, null);
  assert.equal(run.started.headSha, null);
  assert.equal(run.started.planBase, null);
  assert.equal(run.started.worktree, null);
  assert.deepEqual(run.failing.identities, []);
  assert.deepEqual(run.failing.firstLines, {});
  assert.equal(run.completed.baseRed, null);
  assert.deepEqual(run.completed.phaseSeconds, {});

  const runs = record.listRuns({ root: runsRootOf(dir) });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].started.branch, null);

  for (const args of [['report', '--since', '2020-01-01'], ['report', '--since', '2020-01-01', '--json']]) {
    const res = runCli(RECORD_CLI, args, { XDG_STATE_HOME: dir });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr, '');
  }
  const report = JSON.parse(runCli(RECORD_CLI, ['report', '--since', '2020-01-01', '--json'], { XDG_STATE_HOME: dir }).stdout);
  assert.deepEqual(report.branches, [{ branch: record.UNKNOWN_BRANCH, runs: 1, runsToFirstPass: null }]);
  assert.deepEqual(report.topIdentities, []);
});

// --- The report -----------------------------------------------------------------------

test('report counts runs to the first PASS per branch, and the top failing identities', () => {
  const dir = stateDir('case-d');
  const root = runsRootOf(dir);
  const lint = lintLog(path.join(dir, 'ctm-lint.log'), {
    rows: [`[lint-parallel] FAIL ${lintCmd('x-lint.js')} (12ms)`, '  - a.js: 11 lines exceeds its freeze 10'],
  });
  const key = recordKey('lint', 'ctm-lint', lintCmd('x-lint.js'));
  const at = (day) => Date.parse(`2026-03-0${day}T00:00:00Z`);

  const make = (branch, dayNumber, verdict, failing) => {
    const run = record.startRun({ root, mode: 'commit', branch, startedAtMs: at(dayNumber) });
    if (failing) {
      record.markFailing({ runDir: run.runDir, runId: run.runId, phase: 'ctm-lint', rc: 1, atMs: at(dayNumber), logPath: lint });
    }
    record.finishRun({ runDir: run.runDir, runId: run.runId, exitCode: verdict === 'PASS' ? 0 : 1, verdict, finishedAtMs: at(dayNumber) });
  };
  make('a', 1, 'FAIL', true);
  make('a', 2, 'FAIL', true);
  make('b', 3, 'FAIL', true);
  make('a', 4, 'PASS', false);

  const text = runCli(RECORD_CLI, ['report', '--since', '2026-02-01'], { XDG_STATE_HOME: dir });
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^a: 3 run\(s\) to first PASS$/m);
  assert.match(text.stdout, /^b: no PASS yet \(1 runs\)$/m);
 // The identity is counted once per run that named it (the three FAILing runs), and printed with a
 // visible separator (a NUL byte does not survive a terminal, so the report shows `\0`).
  assert.ok(text.stdout.split('\n').includes(`  3  ${key.split('\u0000').join('\\0')}`), text.stdout);

  const json = runCli(RECORD_CLI, ['report', '--since', '2026-02-01', '--json'], { XDG_STATE_HOME: dir });
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.since, '2026-02-01');
  assert.equal(parsed.runs, 4);
  assert.deepEqual(parsed.branches, [
    { branch: 'a', runs: 3, runsToFirstPass: 3 },
    { branch: 'b', runs: 1, runsToFirstPass: null },
  ]);
  assert.deepEqual(parsed.topIdentities, [{ identityKey: key, count: 3 }]);

 // The window is honoured: nothing ran after, and a non-commit mode is never counted.
  const empty = JSON.parse(runCli(RECORD_CLI, ['report', '--since', '2026-04-01', '--json'], { XDG_STATE_HOME: dir }).stdout);
  assert.equal(empty.runs, 0);
  assert.deepEqual(empty.branches, []);
  const fast = record.startRun({ root, mode: 'fast', branch: 'a', startedAtMs: at(9) });
  record.finishRun({ runDir: fast.runDir, runId: fast.runId, exitCode: 0, verdict: 'PASS', finishedAtMs: at(9) });
  assert.equal(JSON.parse(runCli(RECORD_CLI, ['report', '--since', '2026-02-01', '--json'], { XDG_STATE_HOME: dir }).stdout).runs, 4);

 // A branchless run is grouped under (unknown), never dropped.
  const bare = record.startRun({ root, mode: 'commit', startedAtMs: at(5) });
  record.finishRun({ runDir: bare.runDir, runId: bare.runId, exitCode: 0, verdict: 'PASS', finishedAtMs: at(5) });
  const withUnknown = JSON.parse(runCli(RECORD_CLI, ['report', '--since', '2026-02-01', '--json'], { XDG_STATE_HOME: dir }).stdout);
  assert.deepEqual(withUnknown.branches.map((row) => row.branch), ['a', 'b', record.UNKNOWN_BRANCH]);

 // Usage: --since is required and must be a date (exit 2, the module's advisory line).
  const usage = runCli(RECORD_CLI, ['report'], { XDG_STATE_HOME: dir });
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^\[test-gate\] run-record: usage$/m);
  assert.equal(runCli(RECORD_CLI, ['report', '--since', 'yesterday'], { XDG_STATE_HOME: dir }).status, 2);
});
