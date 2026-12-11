'use strict';

// The pre-commit FAST path honours tests/quarantine.json for a root-tier test --
// including when it is the ONLY selected file.
//
// tools/with-test-slots.js#explicitRootTestFiles resolves a single named root test only while a gate
// invocation is present (tools/with-test-slots.js:349), so without one a lone file falls through to
// the wrapper's bare spawn, where the ledger is never read and a correctly quarantined root test
// fails the run. The cases below pin the fast path's transport for that shape, the bare-spawn bypass
// it closes, and the multi-file shape (already correct) it must not disturb.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
const { projectFor } = require('../tools/test-plan');
const fast = require('../tools/fast-precommit');
const { binScript, binDirName, resolveBinDir } = require('../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..');
// The entry-script directory's own name, taken from the resolver: `bin` here, `tools` in the export.
// A fixture root must mirror it, or the fixture's gitignore would miss the symlink in the export.
const BIN_DIR_NAME = binDirName(__dirname);
const FAILING_TEST = 'tests/lone-quarantined.test.js';
const FAILING_NAME = 'a known-broken root assertion';

// The fixture ledgers below are read by a SPAWNED wrapper
// (tools/test-runner-adapter/parts/02-read-delegated.js#loadQuarantine), which defaults `now` to the
// wall clock and has no `now` seam here, so a literal expiry would silently stop quarantining once
// the calendar passed it. Anchor the fixture dates on the wall clock: created yesterday, expires in
// six days -- always active.
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

// A root-tier fixture this file OWNS: its tools/ is the real one (symlinked, so the fast path spawns
// the real wrapper and adapter), its tests are tiny, and its root ledger names the one failing test.
// `ledgerTest` lets a caller write a `(file)`-style whole-file wildcard entry instead of the
// test's own name, the create-memda shape (`lib/landing/never-block.js` writes `(file)` when it
// cannot attribute a named case).
function makeFixture({ ledgerTest = FAILING_NAME } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-root-quarantine-'));
  fs.symlinkSync(resolveBinDir(REPO_ROOT), path.join(root, BIN_DIR_NAME), 'dir');
  const write = (rel, body) => {
    const absolute = path.join(root, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, body);
  };
  write('.gitignore', `${BIN_DIR_NAME}/\n`);
  write(FAILING_TEST, `require('node:test')(${JSON.stringify(FAILING_NAME)}, () => { require('node:assert/strict').equal(1, 2); });\n`);
  write('tests/sibling.test.js', "require('node:test')('sibling', () => {});\n");
  write('tests/test-contracts.json', JSON.stringify({ version: 1, contracts: [] }));
  write('tests/quarantine.json', JSON.stringify({ entries: [] }));
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() });
    assert.equal(result.status, 0, result.stderr);
  }
  fs.writeFileSync(path.join(root, 'tests/quarantine.json'), JSON.stringify({ entries: [{
    file: FAILING_TEST,
    test: ledgerTest,
    evidence: 'deflake sha256:0123456789abcdef 0/10 pass',
    owner: 'example-owner',
    created: day(-1),
    expires: day(+6),
  }] }));
  return root;
}

// The same shape, but the
// failing test lives in a REPO-ROOTED PROJECT lane -- tools/test-gate.sh#project_phase_command runs
// `create-memda-selected` from the repository root with repo-relative file paths -- and its ledger
// keys the file PROJECT-RELATIVE while sitting inside the project directory. That is exactly the
// shape the gate honours through quarantine-lib.js#scopeQuarantineToProjects, and the fast path must
// honour it identically: before this the file was DEFERRED and its ledger was never consulted.
// The project directory is a CALLER argument (never a literal here -- lint/layout-literal-lint.js).
function makeProjectFixture(projectDir) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-project-quarantine-'));
  fs.symlinkSync(resolveBinDir(REPO_ROOT), path.join(root, BIN_DIR_NAME), 'dir');
  const write = (rel, body) => {
    const absolute = path.join(root, rel);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, body);
  };
  write('.gitignore', `${BIN_DIR_NAME}/\n`);
  write(`${projectDir}/tests/lone-quarantined.test.js`, `require('node:test')(${JSON.stringify(FAILING_NAME)}, () => { require('node:assert/strict').equal(1, 2); });\n`);
  write('tests/test-contracts.json', JSON.stringify({ version: 1, contracts: [] }));
  write('tests/quarantine.json', JSON.stringify({ entries: [] }));
  for (const args of [['init', '-q'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test'], ['add', '.'], ['commit', '-qm', 'base']]) {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() });
    assert.equal(result.status, 0, result.stderr);
  }
  // The PROJECT ledger, keyed project-relative (`tests/...`, not `<project>/tests/...`). The ROOT
  // ledger above stays empty, so a green run can only come from the project ledger being read.
  write(`${projectDir}/tests/quarantine.json`, JSON.stringify({ entries: [{
    file: 'tests/lone-quarantined.test.js',
    test: FAILING_NAME,
    evidence: 'deflake sha256:0123456789abcdef 0/10 pass',
    owner: 'example-owner',
    created: day(-1),
    expires: day(+6),
  }] }));
  return { root, file: `${projectDir}/tests/lone-quarantined.test.js` };
}

function makeSlots() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-slots-'));
}

// tools/with-test-slots.js's --slot-dir is its documented test-only hermeticity hook (a private broker
// world), so these cases spawn the REAL wrapper without contending with a live host-wide gate run.
function hermeticSpawnCheck(slots, seen) {
  return async (check) => {
    const index = check.argv.indexOf('tools/with-test-slots.js');
    const argv = index === -1
      ? check.argv
      : [...check.argv.slice(0, index + 1), '--slot-dir', slots, ...check.argv.slice(index + 1)];
    const result = await fast.runCheck({ ...check, argv });
    seen.push({ check, result });
    return result;
  };
}

test('a lone quarantined root test is NOT a failure on the fast path, and still runs', async (t) => {
  const root = makeFixture();
  const slots = makeSlots();
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(slots, { recursive: true, force: true }); });
  const seen = [];

  const outcome = await fast.executeTests({
    opts: { testBudgetMs: 300_000, testFileBudget: 10, base: 'HEAD' },
    root,
    projectDirs: projectDirs(root),
    projectFor: (file) => projectFor(file, root),
    selection: { files: [FAILING_TEST], deferred: [], broad: false, reasons: [], changedTestFiles: [FAILING_TEST] },
    spawnCheck: hermeticSpawnCheck(slots, seen),
  });

  assert.equal(seen.length, 1, 'exactly one focused-test invocation');
  const { check, result } = seen[0];
  assert.ok(
    check.argv.includes('--gate-invocation'),
    `the lone root file is transported through a gate invocation (${check.argv.join(' ')})`,
  );
  assert.equal(result.code, 0, 'the run is GREEN despite a genuinely failing quarantined test');
  assert.match(result.output, /QUARANTINED/, 'the adapter reports the quarantine');
  assert.match(result.output, /# fail 1/, 'the quarantined test still RAN and its failure is visible');
  assert.equal(outcome.failed, false, 'a quarantined root test never blocks the commit');
  assert.deepEqual(outcome.deferred, [], 'nothing had to be deferred');
  const directory = check.argv[check.argv.indexOf('--gate-invocation') + 1];
  assert.equal(fs.existsSync(path.dirname(directory)), false, 'the invocation directory does not leak');
});

test('without the transport the same lone file blocks — the bare-spawn bypass this closes', async (t) => {
  const root = makeFixture();
  const slots = makeSlots();
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(slots, { recursive: true, force: true }); });
  const run = (extra) => spawnSync(
    process.execPath,
    [binScript('with-test-slots.js', __dirname, { root: REPO_ROOT }), '--slot-dir', slots, '--phase', fast.GATE_INVOCATION_PHASE, ...extra, '--', 'node', '--test', FAILING_TEST],
    { cwd: root, encoding: 'utf8', env: sanitizedGitEnv() },
  );

  // The argv the fast path built BEFORE this change: no gate invocation, so the wrapper spawns the
  // file bare and the root ledger is never consulted.
  const bare = run([]);
  assert.notEqual(bare.status, 0, 'the pre-fix argv blocks the commit on a quarantined test');
  assert.doesNotMatch(`${bare.stdout}${bare.stderr}`, /QUARANTINED/);

  // The same file, transported exactly as the fast path now transports it.
  const prepared = await fast.prepareRootInvocation({ dir: root });
  t.after(() => { if (prepared) fs.rmSync(prepared.base, { recursive: true, force: true }); });
  assert.ok(prepared && fs.existsSync(path.join(prepared.directory, 'request.json')), 'the transport is prepared');
  const transported = run(['--gate-invocation', prepared.directory]);
  assert.equal(transported.status, 0, transported.stderr);
  assert.match(transported.stdout, /QUARANTINED/);
});

// The whole-file quarantine wildcard: the create-memda shape. The root
// ledger names the FILE (`test: '(file)'`), not the failing case, because attribution could not name
// one (lib/landing/never-block.js falls back to `(file)`). Before the fix a `(file)` entry was
// honoured ONLY for a case-less failure (crash/hang); a named `not ok` record went straight to
// `failed`, so this run was FAIL despite a valid, unexpired entry. The fast path must honour it
// exactly as it honours a named entry: exit 0, QUARANTINED, and the failure still PRINTED.
test('a `(file)` ledger entry excuses a NAMED root failure on the fast path — green, visible', async (t) => {
  const root = makeFixture({ ledgerTest: '(file)' });
  const slots = makeSlots();
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(slots, { recursive: true, force: true }); });
  const seen = [];

  const outcome = await fast.executeTests({
    opts: { testBudgetMs: 300_000, testFileBudget: 10, base: 'HEAD' },
    root,
    projectDirs: projectDirs(root),
    projectFor: (file) => projectFor(file, root),
    selection: { files: [FAILING_TEST], deferred: [], broad: false, reasons: [], changedTestFiles: [FAILING_TEST] },
    spawnCheck: hermeticSpawnCheck(slots, seen),
  });

  assert.equal(seen.length, 1, 'exactly one focused-test invocation');
  const { result } = seen[0];
  assert.equal(result.code, 0, 'the run is GREEN despite a genuinely failing case excused by the file-level entry');
  assert.match(result.output, /QUARANTINED/, 'the adapter reports the quarantine');
  assert.match(result.output, /# fail 1/, 'the excused test still RAN and its failure is visible, not silent');
  assert.equal(outcome.failed, false, 'a file-level quarantined root test never blocks the commit');
});

test('a quarantined repo-rooted project test is honoured on the fast path — green, visible, ledger read', async (t) => {
  // The OSS installer project's directory, from the layout table -- never a literal here.
  const projectDir = projectDirs(REPO_ROOT)[NAME_TO_PROJECT.get('@memda/installer')];
  const { root, file } = makeProjectFixture(projectDir);
  const slots = makeSlots();
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(slots, { recursive: true, force: true }); });
  const seen = [];

  const outcome = await fast.executeTests({
    opts: { testBudgetMs: 300_000, testFileBudget: 10, base: 'HEAD' },
    root,
    projectDirs: projectDirs(root),
    projectFor: (f) => projectFor(f, root),
    selection: { files: [file], deferred: [], broad: false, reasons: [], changedTestFiles: [file] },
    spawnCheck: hermeticSpawnCheck(slots, seen),
  });

  // The file is RUN, not deferred: tools/test-plan.js already classifies it as this project, and the
  // project is a repo-rooted lane (tools/test-gate.sh#project_phase_command runs it from `$ROOT`).
  assert.equal(seen.length, 1, 'exactly one focused-test invocation — the project file was not deferred');
  const { check, result } = seen[0];
  assert.ok(
    check.argv.includes('--gate-invocation'),
    `the lone project file is transported through a gate invocation (${check.argv.join(' ')})`,
  );
  // The wrapper runs from the repository ROOT and the file is passed repo-relative, exactly as the
  // gate's `create-memda-selected` phase passes it -- that is what makes the adapter fold the
  // project ledger in (quarantine-lib.js#scopeQuarantineToProjects).
  assert.equal(check.cwd, root);
  assert.equal(check.argv[check.argv.length - 1], file);
  assert.equal(result.code, 0, 'the run is GREEN despite a genuinely failing quarantined project test');
  assert.match(result.output, /QUARANTINED/, 'the adapter reports the project-ledger quarantine');
  assert.match(result.output, /# fail 1/, 'the quarantined test still RAN and its failure is visible');
  assert.equal(outcome.failed, false, 'a quarantined project test never blocks the commit');
  assert.deepEqual(outcome.deferred, [], 'nothing had to be deferred');
});

test('a multi-file root chunk keeps today argv — no transport is prepared for it', async () => {
  const seen = [];
  const outcome = await fast.executeTests({
    opts: { testBudgetMs: 300_000, testFileBudget: 10, base: 'HEAD' },
    root: '/fixture-root',
    projectDirs: { ctm: projectDirs(REPO_ROOT).ctm },
    projectFor: () => 'root',
    selection: { files: ['tests/a.test.js', 'tests/b.test.js'], deferred: [], broad: false, reasons: [], changedTestFiles: [] },
    spawnCheck: async (check) => { seen.push(check); return { name: check.name, code: 0, killed: false, seconds: 0, output: '' }; },
  });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].argv, [process.execPath, 'tools/with-test-slots.js', '--', 'node', '--test', 'tests/a.test.js', 'tests/b.test.js']);
  assert.equal(outcome.failed, false);
});

test('the transport degrades to null, never to a throw, on a tree with no git identity', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-precommit-no-git-'));
  try {
    assert.equal(await fast.prepareRootInvocation({ dir }), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
