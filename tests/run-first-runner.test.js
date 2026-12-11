'use strict';
// @test-inputs: ../packages/ctm/bin/run-test-suite.js ../packages/ctm/bin/run-first-file.js ../packages/agent/tests/run-hermetic-lib.js
// The RUNNER half of the run-first contract. A launcher suite given `runFirstFiles` must dispatch
// the named file FIRST -- observed from the launcher's own start events, not from a
// pre-sorted fixture -- while every planned file still runs and reaches the receipt.
//
// The suite drives the REAL TestProcessLauncher.runSuite -> _runFile pipeline over a
// throwaway project of three trivial test files; only the attempt seam (`_runAttempt`,
// the point at which a child process would be spawned) is a controlled double, so no
// host slot, broker client or child process is involved. This is the launcher's own
// start order, which is what the CLI option ultimately controls
// (packages/ctm/bin/run-test-suite.js --run-first-file ->
// packages/agent/tests/run-hermetic.js -> tools/test-runner-adapter -> launcher).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TestProcessLauncher } = require('../tools/test-process-launcher.js');

const TREE = 'a'.repeat(40);
const FILES = ['tests/aaa.test.js', 'tests/bbb.test.js', 'tests/ccc.test.js'];

// The controlled native attempt: the shape a real PASS attempt has, with the same
// terminal cleanup proof the launcher's own test tree uses.
function controlledNativePass() {
  return {
    attempt: 1,
    verdict: 'PASS',
    cause: null,
    startedAt: '2026-11-30T00:00:00.000Z',
    finishedAt: '2026-11-30T00:00:01.250Z',
    durationMs: 1250,
    fileTimeoutMs: 60000,
    processTimeoutMs: 60250,
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    outputBytes: 0,
    outputPath: null,
    outputDigest: null,
    outputTruncated: false,
    stdout: '',
    stderr: '',
    cleanup: { ok: true, terminal: true, fixture: { ok: true }, lease: { ok: true } },
    records: [{ name: 'native pass', ok: true }],
    failed: [],
    quarantined: [],
    skips: [],
    resources: {},
  };
}

function fixtureWorld(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-first-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const rel of files) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "'use strict';\n// trivial run-first fixture file\n");
  }
  return { root, runRoot: path.join(root, 'run') };
}

// Runs one suite over the fixture and reports the order in which the launcher really
// started each file (recorded at the `_runFile` seam) plus the receipt it wrote.
async function runSuite(world, options) {
  const launcher = new TestProcessLauncher({
    scheduler: {
      acquire: async () => { throw new Error('the controlled attempt must never acquire a host slot'); },
      snapshot: () => ({}),
      inFlightCount: () => 0,
      retryFailedAdmissions: () => ({ ok: true, pending: [] }),
    },
    resultCache: { lookup: () => null, record: () => {} },
  });
  launcher._runAttempt = async () => controlledNativePass();
  const started = [];
  const runFile = TestProcessLauncher.prototype._runFile;
  launcher._runFile = async (fileOptions) => {
    started.push(fileOptions.fileSpec.file);
    return runFile.call(launcher, fileOptions);
  };
  const result = await launcher.runSuite({
    project: 'ctm',
    rootDir: world.root,
    runRoot: world.runRoot,
    lane: 'unit',
    tree: TREE,
    files: FILES,
    ...options,
  });
  return { result, started };
}

test('runSuite: --run-first-file naming the last file starts it first and still runs all three', async (t) => {
  const world = fixtureWorld(t, FILES);
  const { result, started } = await runSuite(world, { runFirstFiles: ['tests/ccc.test.js'] });

  assert.deepEqual(started, ['tests/ccc.test.js', 'tests/aaa.test.js', 'tests/bbb.test.js'],
    'the named file is dispatched first; the rest keep the launcher order');
  assert.deepEqual([...result.tests.map((row) => row.file)].sort(), [...FILES].sort(),
    'every planned file still ran');
  for (const row of result.tests) assert.equal(row.verdict, 'PASS', `${row.file} reached a real PASS`);

  const receipt = JSON.parse(fs.readFileSync(path.join(world.runRoot, 'results', 'ctm-unit-result.json'), 'utf8'));
  assert.deepEqual([...receipt.tests.map((row) => row.file)].sort(), [...FILES].sort(),
    'the persisted receipt lists all three files');
  assert.deepEqual(receipt.phases.map((phase) => phase.id).slice(0, 1), ['tests/ccc.test.js'],
    'and its first phase is the run-first file');
});

test('runSuite: without run-first the same three files run in the launcher\'s own order', async (t) => {
  const world = fixtureWorld(t, FILES);
  const { result, started } = await runSuite(world, {});
  assert.deepEqual(started, FILES, 'no run-first list: the default (alphabetical here) order is unchanged');
  assert.deepEqual([...result.tests.map((row) => row.file)].sort(), [...FILES].sort());
});

test('runSuite: a run-first name that matches nothing is ignored, never a missing run', async (t) => {
  const world = fixtureWorld(t, FILES);
  const { result, started } = await runSuite(world, { runFirstFiles: ['tests/does-not-exist.test.js'] });
  assert.deepEqual(started, FILES);
  assert.deepEqual([...result.tests.map((row) => row.file)].sort(), [...FILES].sort());
});

test('runSuite: two run-first names are dispatched in list order', async (t) => {
  const world = fixtureWorld(t, FILES);
  const { started } = await runSuite(world, { runFirstFiles: ['tests/bbb.test.js', 'tests/ccc.test.js'] });
  assert.deepEqual(started, ['tests/bbb.test.js', 'tests/ccc.test.js', 'tests/aaa.test.js']);
});

// ---------------------------------------------------------------------------
// The `--run-first-file` carrier of the two project runners. Each runner parses the
// flag off its own argv (never an env flag -- the --plan/--gate-invocation
// convention) and normalizes every entry from the REPO-relative list the helper
// writes into its OWN project-root-relative form, which is the form
// partitionRunFirst matches.
// ---------------------------------------------------------------------------

// The two projects' runners, loaded through a createRequire rooted at each project
// (tools/lib-repo-layout.js#projectDirs + packages/shared/repo-root.js#resolveAgentDir supply the
// directory names, never a literal here -- tools/layout-literal-lint.js): the specifiers
// stay literal for tools/dynamic-require-lint.js, and the `@test-inputs` header above
// names the same two files, because the impact graph cannot follow a createRequire edge.
const { createRequire } = require('node:module');
const { projectDirs } = require('../tools/lib-repo-layout.js');
const { resolveAgentDir } = require('../packages/shared/repo-root.js');

const REPO_ROOT = path.join(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const AGENT_DIR = path.relative(REPO_ROOT, resolveAgentDir(REPO_ROOT));
const ctmRunner = createRequire(path.join(REPO_ROOT, CTM_DIR, 'package.json'))('./bin/run-test-suite.js');
const hermeticLib = createRequire(path.join(REPO_ROOT, AGENT_DIR, 'package.json'))('./tests/run-hermetic-lib.js');

function listFixture(t, lines) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-first-carrier-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'run-first.txt');
  fs.writeFileSync(file, lines.join('\n'));
  return { dir, file };
}

test('--run-first-file is parsed in both forms and removed from the argv handed to the rest of the CLI', () => {
  assert.deepEqual(ctmRunner.parseRunFirstFileArg(['--tier', 'unit', '--run-first-file', 'list.txt', 'tests/a.test.js']),
    { runFirstFile: 'list.txt', argv: ['--tier', 'unit', 'tests/a.test.js'] });
  assert.deepEqual(ctmRunner.parseRunFirstFileArg(['--run-first-file=list.txt']), { runFirstFile: 'list.txt', argv: [] });
  assert.deepEqual(ctmRunner.parseRunFirstFileArg(['tests/a.test.js']), { runFirstFile: undefined, argv: ['tests/a.test.js'] });
  assert.throws(() => ctmRunner.parseRunFirstFileArg(['--run-first-file']), /--run-first-file/);
  assert.throws(() => ctmRunner.parseRunFirstFileArg(['--run-first-file', '--tier']), /--run-first-file/);
  assert.throws(() => ctmRunner.parseRunFirstFileArg(['--run-first-file=']), /--run-first-file/);

  assert.deepEqual(hermeticLib.extractRunFirstFileArg(['--tier', 'unit', '--run-first-file', 'list.txt']),
    { runFirstFile: 'list.txt', argv: ['--tier', 'unit'] });
  assert.deepEqual(hermeticLib.extractRunFirstFileArg(['--run-first-file=list.txt', 'tests/a.test.js']),
    { runFirstFile: 'list.txt', argv: ['tests/a.test.js'] });
  assert.throws(() => hermeticLib.extractRunFirstFileArg(['--run-first-file']), /--run-first-file/);
  assert.throws(() => hermeticLib.extractRunFirstFileArg(['--run-first-file', '  ']), /--run-first-file/);
});

test('each runner normalizes the repo-relative list into its own project-relative form', (t) => {
  const { file } = listFixture(t, [
    '# a comment',
    '',
    `${CTM_DIR}/tests/thing.test.js`,
    `${CTM_DIR}/tests/thing.test.js`, // duplicate
    `${AGENT_DIR}/tests/w.test.js`,
    'README.md', // names no test under either project root
    '../outside.test.js', // resolves outside the repo root: dropped, never a `..` path
  ]);
 // CTM keeps only its own project's entries, deduplicated, in list order.
  assert.deepEqual(ctmRunner.readRunFirstFile(file, { repoRoot: '/repo', projectRoot: `/repo/${CTM_DIR}` }),
    ['tests/thing.test.js']);
 // Memda is given the SAME repo-relative list and keeps only the memda entries.
  assert.deepEqual(hermeticLib.readRunFirstFile(file, { repoRoot: '/repo', projectRoot: `/repo/${AGENT_DIR}` }),
    ['tests/w.test.js']);
 // An entry that escapes the project root is dropped, never a `..` path.
  assert.deepEqual(ctmRunner.readRunFirstFile(file, { repoRoot: '/repo', projectRoot: `/repo/${CTM_DIR}/tests` }),
    ['thing.test.js']);
});

test('a missing run-first list is a usage error, never a silent empty run', () => {
  assert.throws(() => ctmRunner.readRunFirstFile('/no/such/list.txt', { repoRoot: '/repo', projectRoot: '/repo' }),
    /--run-first-file: cannot read \/no\/such\/list\.txt/);
  assert.throws(() => hermeticLib.readRunFirstFile('/no/such/list.txt', { repoRoot: '/repo', projectRoot: '/repo' }),
    /--run-first-file: cannot read \/no\/such\/list\.txt/);
});

test('memda threads the list through the JSON config the adapter receives', () => {
  const config = hermeticLib.buildExplicitRunnerConfig({
    projectRoot: `/repo/${AGENT_DIR}`, repoRoot: '/repo', files: ['tests/a.test.js'], concurrency: 2,
    runRoot: '/tmp/run', runFirstFiles: ['tests/b.test.js'],
  });
  assert.deepEqual(config.runFirstFiles, ['tests/b.test.js']);
  assert.equal(hermeticLib.buildExplicitRunnerConfig({ projectRoot: `/repo/${AGENT_DIR}`, files: [] }).runFirstFiles, undefined);
});
