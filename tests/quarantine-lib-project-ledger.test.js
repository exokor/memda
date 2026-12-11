'use strict';

// Q5 (HIGH): a gate `*-selected` phase runs from the REPOSITORY ROOT
// (tools/test-gate.sh#project_phase_command's `root|shared-storage|create-memda` arm), so a
// test file's lookup key is repo-relative (`<project>/tests/x.test.js`) while its quarantine
// entry lives in the OWNING project's own ledger, keyed project-relative (`tests/x.test.js`).
// One exact `findQuarantineEntry` match then never lines up and a real quarantine is reported
// FAILED. These tests pin the matcher-boundary fix (tools/quarantine-lib.js's
// scopeQuarantineToProjects) both as a pure unit and end-to-end through runProjectTestFiles.
//
// The project directory names below are ALWAYS taken from tools/lib-repo-layout.js#projectDirs
// (the gate's own table), never spelled as a literal: tools/layout-literal-lint.js fails a test
// file that hardcodes the tools layout, and the fix under test must itself stay generic.

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const quarantineLib = require('../tools/quarantine-lib');
const { runProjectTestFiles } = require('../tools/test-runner-adapter');
const { projectDirs } = require('../tools/lib-repo-layout');

// The gate's own project-directory table for THIS tree: { <project id>: <directory> }.
const PROJECT_DIRS = projectDirs();
const PROJECT_ENTRIES = Object.entries(PROJECT_DIRS);

let tempRoot;
test.before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-project-ledger-'));
});
test.after(() => {
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

// A valid six-field entry (schema: tools/quarantine-lib.js#REQUIRED_FIELDS), keyed
// PROJECT-relative -- exactly how each project's own ledger is written.
function projectEntry(file, overrides = {}) {
  return {
    file,
    test: '(file)',
    evidence: 'tests/.deflake/quarantine-project-ledger.log: Q5 fixture',
    owner: 'q5-fixture',
    created: '2026-11-01',
    expires: '2099-01-01',
    ...overrides,
  };
}

// A fixture tree that models the repository: a RUN ROOT (the repo root for a `*-selected`
// phase) plus, under it, the project directory `dir` with its own tests/quarantine.json. The
// owning directory is passed in, never typed, so the fixture is the export's shape too.
function makeRootedFixture(dir, entries) {
  const root = fs.mkdtempSync(path.join(tempRoot, 'root-'));
  const rootTests = path.join(root, 'tests');
  fs.mkdirSync(rootTests, { recursive: true });
  fs.writeFileSync(path.join(rootTests, 'quarantine.json'), JSON.stringify({ entries: [] }));
  fs.writeFileSync(path.join(rootTests, 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
  const projectTests = path.join(root, dir, 'tests');
  fs.mkdirSync(projectTests, { recursive: true });
  fs.writeFileSync(path.join(projectTests, 'quarantine.json'), JSON.stringify({ entries }));
  fs.writeFileSync(path.join(projectTests, 'x.test.js'), "const test = require('node:test');\ntest('broken fixture', () => { throw new Error('boom'); });\n");
  return root;
}

// --- Pure unit: the matcher-boundary fold ------------------------------------------
test('scopeQuarantineToProjects: a repo-rooted run re-keys a project ledger to repo-relative', () => {
  const [id, dir] = PROJECT_ENTRIES[0];
  const root = makeRootedFixture(dir, [projectEntry('tests/x.test.js')]);
  const own = quarantineLib.loadQuarantine(path.join(root, 'tests', 'quarantine.json'));
  const scoped = quarantineLib.scopeQuarantineToProjects(own, { runRoot: root, repoRoot: root });
  const index = quarantineLib.buildQuarantineIndex(scoped.entries);
  const relFile = path.join(dir, 'tests', 'x.test.js').split(path.sep).join('/');
  assert.ok(
    quarantineLib.findQuarantineEntry(index, relFile, '(file)'),
    `the ${id} ledger entry must match its repo-relative key (${relFile})`,
  );
 // The project-relative spelling must NOT match any more -- it is not the run's key.
  assert.equal(quarantineLib.findQuarantineEntry(index, 'tests/x.test.js', '(file)'), null);
});

test('scopeQuarantineToProjects: a per-project run keeps its project-relative key (unchanged)', () => {
  const [, dir] = PROJECT_ENTRIES[0];
  const root = makeRootedFixture(dir, [projectEntry('tests/x.test.js')]);
  const projectRoot = path.join(root, dir);
  const own = quarantineLib.loadQuarantine(path.join(projectRoot, 'tests', 'quarantine.json'));
  const scoped = quarantineLib.scopeQuarantineToProjects(own, { runRoot: projectRoot, repoRoot: root });
  const index = quarantineLib.buildQuarantineIndex(scoped.entries);
  assert.ok(quarantineLib.findQuarantineEntry(index, 'tests/x.test.js', '(file)'),
    'a run rooted inside the project still matches exactly as before');
});

test('scopeQuarantineToProjects: the run root ledger keeps matching repo-relative paths', () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'root-ledger-'));
  const own = { entries: [projectEntry('tests/root-level.test.js')], expired: [] };
  const scoped = quarantineLib.scopeQuarantineToProjects(own, { runRoot: root, repoRoot: root });
  const index = quarantineLib.buildQuarantineIndex(scoped.entries);
  assert.ok(quarantineLib.findQuarantineEntry(index, 'tests/root-level.test.js', '(file)'));
});

test('scopeQuarantineToProjects: no layout table for the run root leaves the ledger untouched', () => {
  const root = fs.mkdtempSync(path.join(tempRoot, 'bare-'));
  const own = { entries: [projectEntry('tests/x.test.js')], expired: [] };
  const scoped = quarantineLib.scopeQuarantineToProjects(own, { runRoot: root, repoRoot: root });
  assert.deepEqual(scoped.entries, own.entries);
});

// --- End to end: the run that the gate's `*-selected` phase actually performs ---------
// A repo-rooted run of `<project>/tests/x.test.js` whose project ledger quarantines the file
// must come back QUARANTINED, not FAIL. One subtest per project the gate carries, so the fix
// is proven generic (never just create-memda).
function failingChildFactory() {
  return function spawnImpl() {
    const child = new EventEmitter();
    child.pid = 999999999;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from([
        'TAP version 13',
        'not ok 1 - a broken fixture test',
        '  ---',
        '  duration_ms: 1.0',
        "  type: 'test'",
        '  ...',
        '1..1',
        '# tests 1', '# suites 0', '# pass 0', '# fail 1',
        '# cancelled 0', '# skipped 0', '# todo 0', '# duration_ms 3.0', '',
      ].join('\n')));
      child.exitCode = 1;
      child.emit('close', 1, null);
    });
    return child;
  };
}

test('a repo-rooted run honours the owning project ledger (QUARANTINED, not FAILED)', async () => {
  for (const [id, dir] of PROJECT_ENTRIES) {
    const root = makeRootedFixture(dir, [projectEntry('tests/x.test.js')]);
    const runRoot = path.join(root, 'run');
    try {
      const receipt = await runProjectTestFiles({
        noBroker: true,
        project: 'root',
        projectRoot: root,
        repoRoot: root,
        files: [path.join(root, dir, 'tests', 'x.test.js')],
        concurrency: 1,
        mode: 'development',
        runRoot,
        resultPath: path.join(root, 'result.json'),
        timingsPath: path.join(root, 'timings.json'),
        flakyLedgerPath: path.join(root, 'flaky-ledger.jsonl'),
        streaksPath: path.join(root, 'quarantine-streaks.json'),
        attempts: 1,
        tree: 'a'.repeat(40),
        baseEnv: { PATH: process.env.PATH },
        fileTimeoutMs: 20_000,
        processTimeoutMs: 20_250,
        postTestStallGraceMs: 100,
        reportGraceMs: 100,
        cancelGraceMs: 100,
        spawnImpl: failingChildFactory(),
        execFileImpl: (file, args, options, callback) => {
          setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n999999999 1 999999999 1:00:00.00 fake\n'));
          return { on: () => {} };
        },
        sampleIdleCoresImpl: async () => 8,
        loadavgImpl: () => [0, 0, 0],
        quiet: true,
      });
      const row = receipt.result.tests[0];
      assert.equal(row.verdict, 'QUARANTINED', `project ${id} (${dir}): the project ledger entry must quarantine the file, got ${row.verdict}`);
      assert.ok(receipt.result.quarantined.some((q) => q.file === `${dir}/tests/x.test.js`),
        `project ${id}: quarantined diagnostic must name the repo-relative file`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

// --- Schema rule: `test` is a NAME, never the runner's message text ------------------
// A writer landed the flaky-recurrence MESSAGE
// (`tools/flaky-ledger-lib.js#checkRecurrence`) as a row's `test`. That string is not a
// test name, so `findQuarantineEntry`'s substring fallback matched nothing and the red it
// was meant to hold stayed red. `validateQuarantine` now refuses the two message shapes
// (a bracketed runner tag, or the recurrence wording) while the whole-file sentinel
// `(file)` -- which the runner actually matches -- keeps validating.
test('validateQuarantine refuses the runner message as a test name and keeps (file)', () => {
  const entry = (overrides = {}) => ({
    file: 'tests/x.test.js',
    test: '(file)',
    evidence: 'tests/.deflake/x.log: fixture',
    owner: 'fixture',
    created: '2026-11-01',
    expires: '2099-01-01',
    ...overrides,
  });

  assert.doesNotThrow(
    () => quarantineLib.validateQuarantine({ entries: [entry()] }),
    'the whole-file sentinel (file) is a valid test name',
  );

  for (const message of [
    '[flaky-recurrence] tests/hub-bridge-peer.test.js::a real title has recurred 2 times in the last 14 days',
    'foo has recurred 2 times',
    '[test-gate] FAIL ctm-unit (exit 1)',
  ]) {
    assert.throws(
      () => quarantineLib.validateQuarantine({ entries: [entry({ test: message })] }),
      quarantineLib.QuarantineValidationError,
      `validateQuarantine must refuse the runner message as a test name: ${JSON.stringify(message)}`,
    );
  }
});

test('a repo-rooted run still reports FAILED when no project ledger covers the file', async () => {
  const [, dir] = PROJECT_ENTRIES[0];
  const root = makeRootedFixture(dir, []);
  const runRoot = path.join(root, 'run');
  try {
    const receipt = await runProjectTestFiles({
      noBroker: true,
      project: 'root',
      projectRoot: root,
      repoRoot: root,
      files: [path.join(root, dir, 'tests', 'x.test.js')],
      concurrency: 1,
      mode: 'development',
      runRoot,
      resultPath: path.join(root, 'result.json'),
      timingsPath: path.join(root, 'timings.json'),
      flakyLedgerPath: path.join(root, 'flaky-ledger.jsonl'),
      streaksPath: path.join(root, 'quarantine-streaks.json'),
      attempts: 1,
      tree: 'a'.repeat(40),
      baseEnv: { PATH: process.env.PATH },
      fileTimeoutMs: 20_000,
      processTimeoutMs: 20_250,
      postTestStallGraceMs: 100,
      reportGraceMs: 100,
      cancelGraceMs: 100,
      spawnImpl: failingChildFactory(),
      execFileImpl: (file, args, options, callback) => {
        setImmediate(() => callback(null, 'PID  PPID PGID TIME     COMMAND\n999999999 1 999999999 1:00:00.00 fake\n'));
        return { on: () => {} };
      },
      sampleIdleCoresImpl: async () => 8,
      loadavgImpl: () => [0, 0, 0],
      quiet: true,
    });
    assert.equal(receipt.result.tests[0].verdict, 'FAIL', 'an uncovered failing file is still a real FAIL');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Expiry, as the TOTAL predicate the landing readers use: `lib/landing/auto-quarantine.js` reads a
// ledger with `git show <tip>:<ledger>` and never validates it, so it asks the lib which rows still
// COVER a red instead of re-spelling the date rule (a second spelling is how the two drifted apart).
test('isExpired / coverageKeys / supersedeEntries apply the expiry rule to rows read straight off a ledger', () => {
  const now = new Date('2026-12-09T12:28:00.000Z');
  const row = (file, expires) => ({
    file, test: '(file)', evidence: 'landing verifier: failed on the merged tip', owner: 'land-verifier', created: '2026-12-02', expires, note: 'auto-quarantine',
  });
  const lapsed = row('tests/lapsed.test.js', '2026-12-08');
  const live = row('tests/live.test.js', '2026-12-16');
  assert.equal(quarantineLib.isExpired(lapsed, { now }), true, 'a term that ended yesterday is lapsed');
  assert.equal(quarantineLib.isExpired(live, { now }), false, 'a term ending next week still quarantines');
  // A row with no `expires` at all is not PROVABLY lapsed: refusing it is `validateQuarantine`'s job (it
  // throws on the writer's side), never this read's — a read must not drop a row it cannot parse.
  assert.equal(quarantineLib.isExpired({ file: 'tests/unparseable.test.js', test: '(file)' }, { now }), false);
  assert.deepEqual([...quarantineLib.coverageKeys([lapsed, live], { now })], ['tests/live.test.js\t(file)']);
  assert.deepEqual([...quarantineLib.coverageKeys(null, { now })], [], 'a missing ledger covers nothing');
  // ...and the readers are TOTAL on junk: an expiry-free row still covers (nothing provable to drop), and a
  // non-array `current`/`kept` is the empty list, never a TypeError.
  assert.deepEqual([...quarantineLib.coverageKeys([{ file: 'tests/noexp.test.js', test: '(file)' }], { now })], ['tests/noexp.test.js\t(file)']);
  assert.deepEqual(quarantineLib.supersedeEntries(null, null, { now }), [], 'junk in, empty out');
  // The batch renews the lapsed row: it REPLACES it, so one `file\ttest` never lands twice...
  assert.deepEqual(
    quarantineLib.supersedeEntries([lapsed, live], [row('tests/lapsed.test.js', '2026-12-16')], { now }).map((entry) => entry.file),
    ['tests/live.test.js'],
  );
  // ...and a lapsed row the batch does NOT name is left exactly where it is (`current` is never cleaned up).
  assert.deepEqual(
    quarantineLib.supersedeEntries([lapsed], [row('tests/other.test.js', '2026-12-16')], { now }).map((entry) => entry.file),
    ['tests/lapsed.test.js'],
  );
});
