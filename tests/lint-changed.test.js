'use strict';

// The EDIT-TIME lint --
// `tools/lint-changed.js`. An agent runs it right after editing: it selects, per project chain this
// tree carries, only the entries whose declared `inputs` match a changed file (never the whole-tree
// `["**"]` ones and never an `editTime: false` one), runs them through tools/lint-parallel.js narrowed
// with `--only` and diffed against `--base`, and prints ONLY the violation lines the edit introduced,
// each with its fix line. Exit 2 means "this edit introduced a violation"; 0 means "nothing to say"
// (nothing selected, everything clean or PRE-EXISTING, or the budget ran out).
//
// Every fixture is a throwaway git repo under os.tmpdir() with a minimal chain per project directory
// and tiny fixture lint scripts. The project directory NAMES come from tools/lib-repo-layout.js
// (projectDirs) -- a literal spelling of the layout fails tools/layout-literal-lint.js -- and every run
// gets a PRIVATE broker directory, so nothing here touches the developer's own slots or worktrees.

// @test-inputs: ../tools/lint-changed.js ../tools/lint-parallel.js ../tools/lib-repo-layout.js ../tools/gate-base-red.js ../tools/lint-result-store.js ../tools/git-test-env.js ../tools/wait-for.js ../packages/shared/repo-root.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const { main: lintChangedMain, BUDGET_EXCEEDED, DEFAULT_BUDGET_MS } = require('../tools/lint-changed.js');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const { binScript } = require('../packages/shared/repo-root.js');
const { sanitizedGitEnv } = require('../tools/git-test-env.js');
const { waitFor } = require('../tools/wait-for.js');
const { DESCRIPTOR_ENV } = require('../tools/test-slot-delegation.js');
const { CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV } = require('../tools/test-broker-context.js');

const REPO_ROOT = path.resolve(__dirname, '..');
const CHANGED_BIN = binScript('lint-changed.js', __dirname);

// The project directory this fixture models, taken from the tree's own layout table (never spelled).
const CTM_DIR = projectDirs(REPO_ROOT).ctm;

const CHAIN_REL = path.join('lint', 'lint-chain.json');
const POOL_MARKER = 'pool.pid.json';

// --- fixtures -----------------------------------------------------------------------------------

function git(args, cwd) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-changed-'));
  git(['init', '-q'], root);
  git(['config', 'user.name', 'Fixture'], root);
  git(['config', 'user.email', 'fixture@example.invalid'], root);
  git(['config', 'commit.gpgsign', 'false'], root);
  return root;
}

function commitAll(root, message) {
  git(['add', '-A', '.'], root);
  git(['commit', '-q', '--no-verify', '-m', message], root);
}

function writeRel(root, rel, text) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}

// A lint script that reports one violation row per non-comment line of `violations.txt` beside the
// project directory, in the format `failureIdentity.violationLines` reads (an indented dash row).
function violationsScript() {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const rows = fs.readFileSync(path.join(__dirname, '..', 'violations.txt'), 'utf8')",
    "  .split('\\n').filter((row) => row && !row.startsWith('#'));",
    "for (const row of rows) process.stdout.write('  - ' + row + '\\n');",
    'process.exitCode = rows.length ? 1 : 0;',
    '',
  ].join('\n');
}

// A lint script that starts, records WHO its parent is (the pool) and who it is, then sleeps far past
// any budget a test sets -- the shape a hung lint has. Deleting the marker first is the caller's job.
function slowScript() {
  return [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `fs.writeFileSync(path.join(__dirname, '..', ${JSON.stringify(POOL_MARKER)}), JSON.stringify({ pool: process.ppid, lint: process.pid }));`,
    'setTimeout(() => { /* outlives every budget this test sets */ }, 60000);',
    '',
  ].join('\n');
}

function violationsEntry() {
  return [process.execPath, 'scripts/violations.js'];
}

function slowEntry() {
  return [process.execPath, 'scripts/slow.js'];
}

// The fixture chain: two entries whose `inputs` are one changed file each, both with a remedy, plus
// whatever a test adds. The globs are REPO-ROOT-relative, built from the layout table rather
// than spelled.
function fixtureChain({ extraScripts = [], extraEntries = {} } = {}) {
  const violations = violationsEntry();
  const slow = slowEntry();
  const scripts = [violations, slow, ...extraScripts];
  const entries = {
    [violations.join(' ')]: { remedy: 'Delete the row from the fixture list.', inputs: [`${CTM_DIR}/violations.txt`] },
    [slow.join(' ')]: { remedy: 'This entry only sleeps.', inputs: [`${CTM_DIR}/slow.txt`] },
    ...extraEntries,
  };
  return { scripts, entries };
}

/** The fixture repo, committed, with an empty violation list and a clean slow file. */
function makeFixture(options = {}) {
  const root = makeRepo();
  writeRel(root, `${CTM_DIR}/scripts/violations.js`, violationsScript());
  writeRel(root, `${CTM_DIR}/scripts/slow.js`, slowScript());
  writeRel(root, `${CTM_DIR}/violations.txt`, '');
  writeRel(root, `${CTM_DIR}/slow.txt`, 'x\n');
  writeRel(root, `${CTM_DIR}/${CHAIN_REL}`, `${JSON.stringify(fixtureChain(options), null, 2)}\n`);
  commitAll(root, 'fixture base');
  return root;
}

/**
 * A private broker directory per run: the pool a test starts must never queue in the developer's own
 * host broker, and a fixture repo must not carry one (an entry with no declared inputs is keyed over
 * every untracked file in the tree).
 */
function privateBroker(root) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lint-changed-broker-${path.basename(root)}-`));
}

/**
 * The environment a spawned run gets: THIS test process's environment minus the broker context the
 * slot wrapper handed it. A child pointed at the test's own private broker directory must start a
 * fresh root reservation there, not inherit a descriptor/context that names another directory.
 */
function childEnv(extra = {}) {
  const env = { ...process.env };
  for (const name of [DESCRIPTOR_ENV, CONTEXT_ENV, DIR_ENV, PROTOCOL_ENV]) delete env[name];
  return { ...env, ...extra };
}

/** Run the REAL CLI, as an agent (or a harness) would. */
function runCli(root, args, { env = {} } = {}) {
  const brokerDir = privateBroker(root);
  try {
    const run = spawnSync(process.execPath, [CHANGED_BIN, ...args], {
      cwd: root,
      encoding: 'utf8',
      env: childEnv({ CTM_TEST_BROKER_DIR: brokerDir, LINT_PARALLEL_WORKERS: '2', ...env }),
    });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, signal: run.signal };
  } finally {
    fs.rmSync(brokerDir, { recursive: true, force: true });
  }
}

/**
 * Run `main()` in this process with an injectable spawn seam, so a test can count the pool children
 * (or stand in for one) without a broker, a store or a runner. Returns the exit code main set and
 * everything it wrote to stderr.
 */
async function runInProcess(root, args, { spawnImpl, killTreeImpl } = {}) {
  const errLines = [];
  const originalError = console.error;
  const priorExitCode = process.exitCode;
  try {
    console.error = (...parts) => { errLines.push(parts.join(' ')); };
    process.exitCode = undefined;
    await lintChangedMain(args, {
      cwd: root,
      ...(spawnImpl ? { spawnImpl } : {}),
      ...(killTreeImpl ? { killTreeImpl } : {}),
    });
    return { exitCode: process.exitCode, stderr: errLines.join('\n') };
  } finally {
    console.error = originalError;
    process.exitCode = priorExitCode;
  }
}

/** `process.kill(pid, 0)`: false once the pid is gone (ESRCH); EPERM still means "there, not ours". */
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function gone(pid) {
  if (isAlive(pid)) return false;
  return true;
}

/** A bounded sync poll: a killed process needs a moment to be reaped. */
function waitGoneSync(pid, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!gone(pid) && Date.now() < deadline) syncSleep(25);
  return gone(pid);
}

/** A sync sleep without a child process or a busy loop (never `sleep |`, never a shell). */
function syncSleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// --- an introduced violation --------------------------------------------------------------------------------------

test('an edit that introduces a violation exits 2 and prints it with its fix line', () => {
  const root = makeFixture();
  try {
    writeRel(root, `${CTM_DIR}/violations.txt`, 'NEW-VIOLATION-ROW\n');
    const run = runCli(root, ['--files', `${CTM_DIR}/violations.txt`, '--json']);

    assert.equal(run.status, 2, run.stdout + run.stderr);
    assert.match(run.stderr, /^lint-changed: .*scripts[/\\]violations\.js$/m, run.stderr);
    assert.ok(run.stderr.includes('  - NEW-VIOLATION-ROW'), run.stderr);
    assert.ok(run.stderr.includes('  fix: Delete the row from the fixture list.'), run.stderr);

    const report = JSON.parse(run.stdout);
    assert.equal(report.budgetExceeded, false);
    assert.equal(report.selected.length, 1, JSON.stringify(report));
    assert.equal(report.introduced.length, 1, JSON.stringify(report));
    assert.match(report.introduced[0].cmd, /scripts[/\\]violations\.js$/);
    assert.deepEqual(report.introduced[0].lines, ['NEW-VIOLATION-ROW']);
    assert.equal(report.introduced[0].fix, 'Delete the row from the fixture list.');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- an undeclared file --------------------------------------------------------------------------------------

test('a file no entry declares exits 0, prints nothing, and starts no runner', () => {
  const root = makeFixture();
  try {
    writeRel(root, `${CTM_DIR}/notes.md`, 'no chain entry declares this file\n');
    const run = runCli(root, ['--files', `${CTM_DIR}/notes.md`, '--json']);

    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.stderr, '', 'nothing is printed for a file no entry declares');
    const report = JSON.parse(run.stdout);
    assert.deepEqual(report, { selected: [], introduced: [], budgetExceeded: false });
    // The counter file: neither fixture lint ran, so no pool ever started one.
    assert.equal(fs.existsSync(path.join(root, CTM_DIR, POOL_MARKER)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('no pool child is spawned at all for an undeclared file (spawn seam)', async () => {
  const root = makeFixture();
  try {
    writeRel(root, `${CTM_DIR}/notes.md`, 'no chain entry declares this file\n');
    const spawns = [];
    const run = await runInProcess(root, ['--files', `${CTM_DIR}/notes.md`], {
      spawnImpl: (...args) => { spawns.push(args); throw new Error('lint-changed must not spawn a runner here'); },
    });
    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(run.stderr, '');
    assert.deepEqual(spawns, [], 'a run with no selected entry starts nothing');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- a pre-existing violation --------------------------------------------------------------------------------------

test('a violation that already exists at HEAD is not printed and exits 0', () => {
  const root = makeFixture();
  try {
    writeRel(root, `${CTM_DIR}/violations.txt`, 'PRE-EXISTING-ROW\n');
    commitAll(root, 'the violation is already on the base');
    // The edit touches the file (so the entry is selected) but adds only a comment row: the one
    // violation is the base's own.
    writeRel(root, `${CTM_DIR}/violations.txt`, 'PRE-EXISTING-ROW\n# a comment the fixture lint ignores\n');

    const run = runCli(root, ['--files', `${CTM_DIR}/violations.txt`, '--json']);

    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.ok(!run.stderr.includes('PRE-EXISTING-ROW'), run.stderr);
    assert.equal(run.stderr, '');
    const report = JSON.parse(run.stdout);
    // It WAS selected and it DID fail -- on a line the base prints too, so nothing is introduced.
    assert.equal(report.selected.length, 1, JSON.stringify(report));
    assert.deepEqual(report.introduced, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the pool reports the entry as PRE-EXISTING in its JSON row', () => {
  const root = makeFixture();
  try {
    writeRel(root, `${CTM_DIR}/violations.txt`, 'PRE-EXISTING-ROW\n');
    commitAll(root, 'the violation is already on the base');
    writeRel(root, `${CTM_DIR}/violations.txt`, 'PRE-EXISTING-ROW\n# touched\n');
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-changed-report-'));
    const jsonPath = path.join(scratch, 'pool-report.json');
    const brokerDir = privateBroker(root);
    try {
      const run = spawnSync(process.execPath, [
        binScript('lint-parallel.js', __dirname),
        '--config', CHAIN_REL,
        '--only', violationsEntry().join(' '),
        '--base', 'HEAD',
        '--json', jsonPath,
      ], {
        cwd: path.join(root, CTM_DIR),
        encoding: 'utf8',
        env: childEnv({ CTM_TEST_BROKER_DIR: brokerDir, LINT_PARALLEL_WORKERS: '2' }),
      });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const rows = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      assert.equal(rows.length, 1, JSON.stringify(rows));
      assert.equal(rows[0].verdict, 'PRE-EXISTING');
      assert.equal(rows[0].status, 1, 'the entry itself is still red on its own tree');
      assert.equal(rows[0].preExisting, 1);
      assert.deepEqual(rows[0].introduced, []);
      assert.equal(rows[0].fix, 'Delete the row from the fixture list.');
      assert.equal(rows[0].cached, false);
    } finally {
      fs.rmSync(brokerDir, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the shape the pool could not attribute -----------------------------------------------------

test('an entry whose own output carries no `  - ` row still counts as introduced', () => {
  // tools/test-hygiene-lint.js is the real case: its H-3..H-8 rows are
  // `[test-hygiene] H-5 <file>:<line>: <reason>`, which the differential's row parser does not read,
  // so the pool keeps the entry's FAIL and can attribute no line to it. The edit's tree is red all the
  // same, and saying nothing would report a clean edit for lint work that failed.
  const loud = [process.execPath, 'scripts/loud.js'];
  const root = makeFixture({
    extraScripts: [loud],
    extraEntries: { [loud.join(' ')]: { remedy: 'Fix the loud finding.', inputs: [`${CTM_DIR}/loud.txt`] } },
  });
  try {
    writeRel(root, `${CTM_DIR}/scripts/loud.js`, "process.stdout.write('[fixture] a finding the row parser does not read\\n');\nprocess.exitCode = 1;\n");
    writeRel(root, `${CTM_DIR}/loud.txt`, 'touched\n');
    commitAll(root, 'the loud entry');

    const run = runCli(root, ['--files', `${CTM_DIR}/loud.txt`, '--json']);
    assert.equal(run.status, 2, run.stdout + run.stderr);
    assert.match(run.stderr, /^lint-changed: .*scripts[/\\]loud\.js$/m, run.stderr);
    assert.ok(run.stderr.includes('  fix: Fix the loud finding.'), run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.introduced.length, 1, JSON.stringify(report));
    assert.deepEqual(report.introduced[0].lines, [], 'no line is invented for a lint that prints another shape');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the pool budget --------------------------------------------------------------------------------------

test('the budget kills the pool child and exits 0 with exactly the budget line', async () => {
  const root = makeFixture();
  try {
    writeRel(root, `${CTM_DIR}/slow.txt`, 'x\ny\n');
    const spawns = [];
    const run = await runInProcess(root, ['--files', `${CTM_DIR}/slow.txt`, '--budget-ms', '200'], {
      // The seam stands in for the pool with a REAL process that outlives the budget, so the kill is
      // observed rather than asserted about a stub.
      spawnImpl: (cmd, args, options) => {
        spawns.push({ cmd, args, cwd: options.cwd, detached: options.detached });
        return spawn(process.execPath, ['-e', 'setTimeout(() => { /* outlives the budget */ }, 60000)'], options);
      },
    });

    assert.equal(run.exitCode, 0, run.stderr);
    assert.equal(run.stderr.trim(), BUDGET_EXCEEDED);
    assert.equal(spawns.length, 1, 'exactly one pool child was started');
    // The contract the pool is driven with: the chain, the base, the JSON report and `--only`.
    assert.equal(spawns[0].cwd, path.join(root, CTM_DIR));
    assert.deepEqual(spawns[0].args.slice(0, 4), [
      binScript('lint-parallel.js', __dirname), '--config', CHAIN_REL, '--base',
    ]);
    assert.ok(spawns[0].args.includes('--json'), spawns[0].args.join(' '));
    assert.ok(spawns[0].args.includes('--only'), spawns[0].args.join(' '));
    assert.ok(spawns[0].args.includes(slowEntry().join(' ')), spawns[0].args.join(' '));

    const pid = spawns[0].pid;
    assert.ok(await waitFor(() => gone(pid), { label: `pool child ${pid} reaped` }),
      `the killed pool child ${pid} is still alive`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a real run past its budget stops the pool AND the lint the pool detached', () => {
  const root = makeFixture();
  try {
    writeRel(root, `${CTM_DIR}/slow.txt`, 'x\ny\n');
    const run = runCli(root, ['--files', `${CTM_DIR}/slow.txt`, '--budget-ms', '3000']);

    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(run.stderr.trim(), BUDGET_EXCEEDED);
    // The fixture lint records its parent (the pool) and itself; the pool spawns every lint in its OWN
    // process group, so the group signal alone would leave the lint running -- both must be gone.
    const marker = JSON.parse(fs.readFileSync(path.join(root, CTM_DIR, POOL_MARKER), 'utf8'));
    assert.ok(waitGoneSync(marker.pool), `the pool child ${marker.pool} is still alive`);
    assert.ok(waitGoneSync(marker.lint), `the detached lint ${marker.lint} is still alive`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- the never-selected rules -------------------------------------------------------------------

test('an entry with editTime:false or inputs:["**"] is never selected', () => {
  const wholeTree = [process.execPath, 'scripts/whole.js'];
  const off = [process.execPath, 'scripts/off.js'];
  const wholeMarker = `${CTM_DIR}/whole.marker`;
  const offMarker = `${CTM_DIR}/off.marker`;
  const root = makeFixture({
    extraScripts: [wholeTree, off],
    extraEntries: {
      [wholeTree.join(' ')]: { remedy: 'Whole-tree entry.', inputs: ['**'] },
      [off.join(' ')]: { remedy: 'Edit-time-off entry.', inputs: [`${CTM_DIR}/off.txt`], editTime: false },
    },
  });
  try {
    // Both fixture lints prove they ran by writing their own marker.
    writeRel(root, `${CTM_DIR}/scripts/whole.js`, "require('node:fs').writeFileSync(require('node:path').join(__dirname, '..', 'whole.marker'), 'ran');\n");
    writeRel(root, `${CTM_DIR}/scripts/off.js`, "require('node:fs').writeFileSync(require('node:path').join(__dirname, '..', 'off.marker'), 'ran');\n");
    commitAll(root, 'the two never-selected entries');
    writeRel(root, `${CTM_DIR}/nobody.txt`, 'only the whole-tree entry matches this\n');
    writeRel(root, `${CTM_DIR}/off.txt`, 'only the editTime:false entry matches this\n');

    const undeclared = runCli(root, ['--files', `${CTM_DIR}/nobody.txt`, '--json']);
    assert.equal(undeclared.status, 0, undeclared.stdout + undeclared.stderr);
    assert.deepEqual(JSON.parse(undeclared.stdout).selected, [], 'the whole-tree entry is skipped at edit time');

    const offRun = runCli(root, ['--files', `${CTM_DIR}/off.txt`, '--json']);
    assert.equal(offRun.status, 0, offRun.stdout + offRun.stderr);
    assert.deepEqual(JSON.parse(offRun.stdout).selected, [], 'an editTime:false entry is skipped at edit time');

    assert.equal(fs.existsSync(path.join(root, wholeMarker)), false, 'the whole-tree lint never ran');
    assert.equal(fs.existsSync(path.join(root, offMarker)), false, 'the edit-time-off lint never ran');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- usage errors -------------------------------------------------------------------------------

test('a usage error exits 1 and names the problem; the default budget is the documented one', () => {
  const root = makeFixture();
  try {
    assert.equal(DEFAULT_BUDGET_MS, 120000);

    const noFiles = runCli(root, []);
    assert.equal(noFiles.status, 1, noFiles.stdout + noFiles.stderr);
    assert.match(noFiles.stderr, /at least one --files <path> is required/);

    const unknown = runCli(root, ['--files', `${CTM_DIR}/notes.md`, '--nope']);
    assert.equal(unknown.status, 1, unknown.stdout + unknown.stderr);
    assert.match(unknown.stderr, /unknown argument --nope/);

    const badBudget = runCli(root, ['--files', `${CTM_DIR}/notes.md`, '--budget-ms', 'nope']);
    assert.equal(badBudget.status, 1, badBudget.stdout + badBudget.stderr);
    assert.match(badBudget.stderr, /--budget-ms needs a positive number of milliseconds/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a path outside the repository is ignored, not resolved', () => {
  const root = makeFixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-changed-outside-'));
  try {
    writeRel(root, `${CTM_DIR}/violations.txt`, 'NEW-VIOLATION-ROW\n');
    writeRel(outside, 'elsewhere.txt', 'not in this repository\n');
    const run = runCli(root, ['--files', path.join(outside, 'elsewhere.txt'), '--json']);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(JSON.parse(run.stdout).selected, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
