'use strict';

// The defect: in a branch-first merge (`git merge main` on a branch, so HEAD = branch and
// MERGE_HEAD = main) a freeze-ledger value MAIN raised in its own admitted commit is read as a new
// raise by both freeze checks — the isolation rule composed the ledger against the SMALLEST value either parent
// carried (the probe below), and tools/file-size-lint.js compared against `HEAD:` alone. The fix
// derives both admission bounds from the three-way ceiling the ledger merge driver itself computes
// for (merge base, HEAD, MERGE_HEAD): tools/freeze-merge-bound.js `freezeMergeBound`.
//
// Every fixture is a throwaway repo/dir under os.tmpdir() (never a write into the tree), and
// every `git` subprocess gets `sanitizedGitEnv()` so a leaked GIT_DIR can never reach the real repo.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { freezeMergeBound } = require('../tools/freeze-merge-bound.js');
const { freezeWithinBound, freezeLedgerRaises } = require('../tools/check-isolated-commit.js');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { projectDirs } = require('../tools/lib-repo-layout.js');

// The layout is DERIVED, never spelled (tools/layout-literal-lint.js: the OSS export moves the
// project directories and `tools/`), so the require specifiers resolve the two CLIs and the ledger
// path is built from the layout table.
const REPO_ROOT = path.resolve(__dirname, '..');
const FILE_SIZE_LINT = require.resolve('../tools/file-size-lint.js');
const LEDGER_MERGE = require.resolve('../tools/ledger-merge.js');
const F = `${projectDirs(REPO_ROOT).ctm}/lint/file-size-freeze.json`;
const BASE_SHA = '0123456789abcdef0123456789abcdef01234567';
const MAX_BUFFER = 64 * 1024 * 1024;

const ledger = (files) => `${JSON.stringify({ version: 1, files }, null, 2)}\n`;

function git(cwd, args) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8' });
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function initRepo(t, prefix) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  return root;
}

// The three-way matrix one row per rule. `base: undefined` is a merge base that predates
// the ledger; `expected: null` is "no bound, the caller keeps its own stricter rule".
const MATRIX = [
  { name: 'one side raised the value -> the raised value', base: { 'a.js': 100 }, head: { 'a.js': 100 }, mergeHead: { 'a.js': 150 }, expected: { 'a.js': 150 } },
  { name: 'one side lowered the value -> the lowered value', base: { 'a.js': 100 }, head: { 'a.js': 90 }, mergeHead: { 'a.js': 100 }, expected: { 'a.js': 90 } },
  { name: 'both lowered -> the tighter of the two', base: { 'a.js': 100 }, head: { 'a.js': 95 }, mergeHead: { 'a.js': 90 }, expected: { 'a.js': 90 } },
  { name: 'both grew -> ours + theirs - base', base: { 'a.js': 100 }, head: { 'a.js': 120 }, mergeHead: { 'a.js': 130 }, expected: { 'a.js': 150 } },
  {
    name: 'base key deleted on one side, unchanged on the other -> the key is omitted',
    base: { 'a.js': 100, 'b.js': 200 }, head: { 'a.js': 100 }, mergeHead: { 'a.js': 100, 'b.js': 200 },
    expected: { 'a.js': 100 },
  },
  {
    name: 'delete vs edit -> no bound (conflict)',
    base: { 'a.js': 100, 'b.js': 200 }, head: { 'a.js': 100 }, mergeHead: { 'a.js': 100, 'b.js': 250 },
    expected: null,
  },
  {
    name: 'a merge base without the ledger reads as empty, so either side\'s keys are admitted',
    base: undefined, head: { 'a.js': 100 }, mergeHead: { 'b.js': 50 },
    expected: { 'a.js': 100, 'b.js': 50 },
  },
];

// An in-memory `git` seam: the exact argv the helper issues -> stdout; a missing key is a non-zero
// exit (null), which is what every "cannot read this ref" case needs.
function seamGit(answers) {
  const key = (args) => args.join(' ');
  return (args) => (Object.prototype.hasOwnProperty.call(answers, key(args)) ? answers[key(args)] : null);
}

function seamFor({ base, head, mergeHead, bases = [BASE_SHA] }) {
  const answers = {
    'rev-parse --verify --quiet MERGE_HEAD': 'deadbeef\n',
    [`show HEAD:${F}`]: ledger(head),
    [`show MERGE_HEAD:${F}`]: ledger(mergeHead),
    'merge-base --all HEAD MERGE_HEAD': `${bases.join('\n')}\n`,
  };
  if (base !== undefined) answers[`show ${bases[0]}:${F}`] = ledger(base);
  return seamGit(answers);
}

// The same shape in a real repository: base commit, both parents committed, then a merge in progress
// (a conflicted merge is fine — the helper reads commits, never the index or the working tree).
function matrixRepo(t, { base, head, mergeHead }) {
  const root = initRepo(t, 'freeze-bound-matrix-');
  writeFile(root, 'README.md', 'base\n');
  if (base !== undefined) writeFile(root, F, ledger(base));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '--allow-empty', '-m', 'base']);
  git(root, ['checkout', '-q', '-b', 'other']);
  writeFile(root, F, ledger(mergeHead));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '--allow-empty', '-m', 'other']);
  git(root, ['checkout', '-q', 'main']);
  writeFile(root, F, ledger(head));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '--allow-empty', '-m', 'head']);
  spawnSync('git', ['merge', '--no-commit', '--no-ff', 'other'], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' });
  return root;
}

test('helper: the base/HEAD/MERGE_HEAD matrix over the git seam', () => {
  for (const item of MATRIX) {
    const bound = freezeMergeBound({ cwd: '/nonexistent', spec: F, git: seamFor(item) });
    assert.deepEqual(bound, item.expected === null ? null : { files: item.expected }, item.name);
  }
  const noMergeHead = seamGit({ [`show HEAD:${F}`]: ledger({ 'a.js': 1 }) });
  assert.equal(freezeMergeBound({ cwd: '/nonexistent', spec: F, git: noMergeHead }), null, 'no MERGE_HEAD -> no bound');
  const headLacks = seamFor({ base: { 'a.js': 1 }, head: { 'a.js': 1 }, mergeHead: { 'a.js': 1 } });
  const missingHead = (args) => (args[1] === `HEAD:${F}` ? null : headLacks(args));
  assert.equal(freezeMergeBound({ cwd: '/nonexistent', spec: F, git: missingHead }), null, 'HEAD lacks the ledger -> no bound');
  const twoBases = seamFor({ base: { 'a.js': 1 }, head: { 'a.js': 1 }, mergeHead: { 'a.js': 1 }, bases: [BASE_SHA, 'fedcba9876543210fedcba9876543210fedcba98'] });
  assert.equal(freezeMergeBound({ cwd: '/nonexistent', spec: F, git: twoBases }), null, 'two merge bases -> no bound');
  const notJson = seamFor({ base: { 'a.js': 1 }, head: { 'a.js': 1 }, mergeHead: { 'a.js': 1 } });
  const brokenBlob = (args) => (args[0] === 'show' && args[1] === `MERGE_HEAD:${F}` ? 'not json' : notJson(args));
  assert.equal(freezeMergeBound({ cwd: '/nonexistent', spec: F, git: brokenBlob }), null, 'a blob that is not a ledger -> no bound');
  const noFiles = seamFor({ base: { 'a.js': 1 }, head: { 'a.js': 1 }, mergeHead: { 'a.js': 1 } });
  const arrayFiles = (args) => (args[0] === 'show' && args[1] === `MERGE_HEAD:${F}` ? JSON.stringify({ version: 1, files: [1] }) : noFiles(args));
  assert.equal(freezeMergeBound({ cwd: '/nonexistent', spec: F, git: arrayFiles }), null, 'non-object `files` -> no bound');
});

test('helper: the same matrix in real temp repositories', (t) => {
  for (const item of MATRIX) {
    const root = matrixRepo(t, item);
    const bound = freezeMergeBound({ cwd: root, spec: F });
    assert.deepEqual(bound, item.expected === null ? null : { files: item.expected }, item.name);
  }
  const nonMerge = initRepo(t, 'freeze-bound-nomerge-');
  writeFile(nonMerge, F, ledger({ 'a.js': 100 }));
  git(nonMerge, ['add', '-A']);
  git(nonMerge, ['commit', '-q', '-m', 'only']);
  assert.equal(freezeMergeBound({ cwd: nonMerge, spec: F }), null, 'no merge in progress -> no bound');
});

// Probe: base {server.js:54368, a.js:2000}; main raises server.js to 54375 in
// its own admitted commit; the branch lowers a.js to 1900 and merges main. `stage` writes the ledger
// the merge would land and stages it. Both sides edit the ledger, so git leaves the path conflicted —
// irrelevant here: the checks read commits and the index, not the working tree.
function probeCaseB(t) {
  const root = initRepo(t, 'freeze-bound-caseb-');
  const stage = (files) => {
    writeFile(root, F, ledger(files));
    git(root, ['add', F]);
  };
  writeFile(root, F, ledger({ 'server.js': 54368, 'a.js': 2000 }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  git(root, ['checkout', '-q', '-b', 'branch']);
  writeFile(root, F, ledger({ 'server.js': 54368, 'a.js': 1900 }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'branch lowers a.js']);
  git(root, ['checkout', '-q', 'main']);
  writeFile(root, F, ledger({ 'server.js': 54375, 'a.js': 2000 }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'main raises server.js']);
  git(root, ['checkout', '-q', 'branch']);
  spawnSync('git', ['merge', '--no-commit', '--no-ff', 'main'], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' });
  return { root, stage };
}

test('the isolation rule admits the composed ledger of a branch-first merge', (t) => {
  const { root, stage } = probeCaseB(t);
  stage({ 'server.js': 54375, 'a.js': 1900 });
  assert.deepEqual(freezeLedgerRaises(root, [F], { mergeCommit: true, env: {} }), []);
});

test('un-lowering is still refused (staged value above the bound the branch lowered)', (t) => {
  const root = initRepo(t, 'freeze-bound-unlower-');
  writeFile(root, F, ledger({ 'a.js': 2000 }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  git(root, ['checkout', '-q', '-b', 'branch']);
  writeFile(root, F, ledger({ 'a.js': 1900 }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'branch lowers a.js']);
  git(root, ['checkout', '-q', 'main']);
  git(root, ['commit', '-q', '--allow-empty', '-m', 'main leaves the ledger alone']);
  git(root, ['checkout', '-q', 'branch']);
  spawnSync('git', ['merge', '--no-commit', '--no-ff', 'main'], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' });
  writeFile(root, F, ledger({ 'a.js': 2000 }));
  git(root, ['add', F]);
 // The bound is the branch's lowering, and the un-lowered staged value is outside it -- the exact
 // rule that replaces min-over-parents. The call shape mirrors the assertion it extends
 // (tests/check-isolated-commit.test.js:300, `{ env: {} }`).
  const bound = freezeMergeBound({ cwd: root, spec: F });
  assert.deepEqual(bound, { files: { 'a.js': 1900 } }, 'the branch lowering is the bound');
  assert.equal(freezeWithinBound(ledger({ 'a.js': 2000 }), bound.files), false, 'the un-lowered value is outside the bound');
  assert.deepEqual(freezeLedgerRaises(root, [F], { env: {} }), [F],
    'the composed ledger takes the branch lowering; HEAD cannot un-lower it back to main\'s value');
 // The real commit-time caller passes mergeCommit: true, where the staged ledger is byte-identical to
 // MERGE_HEAD's copy -- the inherit admit must not let that verbatim copy un-lower the branch's value.
  assert.deepEqual(freezeLedgerRaises(root, [F], { mergeCommit: true, env: {} }), [F],
    'taking main\'s ledger verbatim on the real merge-commit path still un-lowers a.js');
});

test('a value above the bound, and a key no parent carries, are both refused', (t) => {
  const { root, stage } = probeCaseB(t);
  stage({ 'server.js': 54376, 'a.js': 1900 });
  assert.deepEqual(freezeLedgerRaises(root, [F], { mergeCommit: true, env: {} }), [F], 'one above the bound');
  stage({ 'server.js': 54375, 'a.js': 1900, 'd.js': 100 });
  assert.deepEqual(freezeLedgerRaises(root, [F], { mergeCommit: true, env: {} }), [F], 'a key no side carries');
});

test('with two merge bases the verdict falls back to min-over-parents', (t) => {
  const { root, stage } = probeCaseB(t);
  stage({ 'server.js': 54375, 'a.js': 1900 });
  const twoBases = (args) => {
    if (args[0] === 'merge-base') return `${BASE_SHA}\nfedcba9876543210fedcba9876543210fedcba98\n`;
    try {
      return execFileSync('git', args, { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8', maxBuffer: MAX_BUFFER, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null; /* expected: the seam answers "missing ref" the way the default does */
    }
  };
  assert.deepEqual(freezeLedgerRaises(root, [F], { mergeCommit: true, env: {} }), [], 'the bound admits it');
  assert.deepEqual(freezeLedgerRaises(root, [F], { mergeCommit: true, env: {}, git: twoBases }), [F],
    'no single merge base -> today\'s stricter min-over-parents verdict, never a laxer one');
});

test('file-size-lint mid-merge uses the three-way bound instead of HEAD\'s ledger', (t) => {
  const root = initRepo(t, 'freeze-bound-lint-');
 // The lint's own ledger lives at config.freezePath beside the config, keyed relative to the
 // project root (tests/file-size-lint.test.js fixtures), not at the CTM path F above.
  const LINT_FREEZE = 'lint/file-size-freeze.json';
  const config = path.join(root, 'lint', 'file-size.config.json');
  const run = () => spawnSync(process.execPath, [FILE_SIZE_LINT, '--config', config], { encoding: 'utf8', cwd: root });
  const size = (lines) => 'const a = 1;\n'.repeat(lines);
  writeFile(root, 'lint/file-size.config.json', JSON.stringify({
    roots: ['.'], include: ['*.js'], exclude: [], maxFileLines: 1500,
    baselinePath: 'file-size-baseline.json', freezePath: 'file-size-freeze.json',
  }));
  writeFile(root, LINT_FREEZE, ledger({ 'server.js': 54368, 'a.js': 2000 }));
  writeFile(root, 'server.js', size(54368));
  writeFile(root, 'a.js', size(2000));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  git(root, ['checkout', '-q', '-b', 'branch']);
  writeFile(root, LINT_FREEZE, ledger({ 'server.js': 54368, 'a.js': 1900 }));
  writeFile(root, 'a.js', size(1900));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'branch lowers a.js']);
  git(root, ['checkout', '-q', 'main']);
  writeFile(root, LINT_FREEZE, ledger({ 'server.js': 54375, 'a.js': 2000 }));
  writeFile(root, 'server.js', size(54375));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'main raises server.js']);
  git(root, ['checkout', '-q', 'branch']);
  spawnSync('git', ['merge', '--no-commit', '--no-ff', 'main'], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' });
  assert.ok(fs.existsSync(path.join(root, '.git', 'MERGE_HEAD')), 'the fixture is mid-merge');
 // The composed ledger the ceiling driver would write, with every file at its frozen size.
  writeFile(root, LINT_FREEZE, ledger({ 'server.js': 54375, 'a.js': 1900 }));
  writeFile(root, 'server.js', size(54375));
  writeFile(root, 'a.js', size(1900));
  const within = run();
  assert.equal(within.status, 0, within.stdout + within.stderr);
  assert.doesNotMatch(within.stderr, /freeze raised/, 'main\'s admitted raise is not re-reported in the merged tree');
 // One line above the bound: the raise is reported against the BOUND, not against HEAD (54368).
  writeFile(root, LINT_FREEZE, ledger({ 'server.js': 54376, 'a.js': 1900 }));
  writeFile(root, 'server.js', size(54376));
  const above = run();
  assert.equal(above.status, 1, above.stdout);
  assert.match(above.stderr, /server\.js: freeze raised 54375 → 54376 \(freeze values only move down\)/);
});

test('meta: the bound equals the bytes git\'s own ledger merge driver writes', (t) => {
  const root = initRepo(t, 'freeze-bound-meta-');
  writeFile(root, '.gitattributes', `${F} merge=ledger-ceiling\n`);
  git(root, ['config', 'merge.ledger-ceiling.driver', `"${process.execPath}" "${LEDGER_MERGE}" ceiling %O %A %B`]);
  writeFile(root, F, ledger({ 'server.js': 54368, 'a.js': 2000, 'c.js': 3000 }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'base']);
  git(root, ['checkout', '-q', '-b', 'main2']);
  writeFile(root, F, ledger({ 'server.js': 54375, 'a.js': 2000, 'c.js': 3000 }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'main raises server.js']);
  git(root, ['checkout', '-q', 'main']);
  writeFile(root, F, ledger({ 'server.js': 54368, 'a.js': 1900, 'c.js': 3000 }));
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'branch lowers a.js']);
  const merged = spawnSync('git', ['merge', '--no-commit', '--no-ff', 'main2'], { cwd: root, env: sanitizedGitEnv(), encoding: 'utf8' });
  assert.equal(merged.status, 0, `${merged.stdout}${merged.stderr}`);
  const staged = fs.readFileSync(path.join(root, F), 'utf8');
  const stagedFiles = JSON.parse(staged).files;
  assert.deepEqual(stagedFiles, { 'server.js': 54375, 'a.js': 1900, 'c.js': 3000 }, 'the driver composed both admitted edits');
  const bound = freezeMergeBound({ cwd: root, spec: F });
  assert.ok(bound, 'the bound is computable in the merged tree');
  assert.equal(freezeWithinBound(staged, bound.files), true, 'what the driver writes is inside the bound');
  for (const [key, value] of Object.entries(stagedFiles)) {
    assert.equal(freezeWithinBound(ledger({ ...stagedFiles, [key]: value + 1 }), bound.files), false, `${key} one above the bound`);
  }
});
