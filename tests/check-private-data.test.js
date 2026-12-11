'use strict';

// The repository-level half of the tools/check-private-data.js wrapper contract.
//
// tools/check-private-data.test.js owns the verdicts (exit codes, rule ids, guard b/c).
// This file owns the three things that are about the WRAPPER as a repo artefact rather than about
// one scan:
//
// * where the scan root comes from (PRIVATE_DATA_SCAN_ROOT, else this repository root);
// * that the wrapper hands the engine the engine's own flags -- a caller's `--checks` is what
// decides the check set, and the retired flags are inert;
// * that its engine specifier resolves, from the wrapper's OWN directory, to this tree's real
// engine file. The specifier itself is layout-relative (`../tools/privacy/cli` here,
// `./privacy/cli` at tools/check-private-data.js in the export), so the test derives it from the
// wrapper's text instead of pinning either spelling.
//
// The fingerprint/baseline machinery this file used to pin (`packageRelativePath`,
// `fingerprintsForFindings`, `loadBaseline`, the version-2 warning) is GONE with the reader itself
// so its two layout tests were deleted rather than re-pointed: there is no fingerprint to
// make layout-independent any more. The replacement for "the baseline suppressed exactly this
// finding" is the value-keyed waiver in routing.json, tested by tests/privacy-waiver.test.js and
// tests/privacy-migrate-legacy.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { binScript } = require('../packages/shared/repo-root');
// A test that runs `git` itself must never inherit GIT_DIR/GIT_WORK_TREE from an ambient git
// process. The child
// SCANNER gets its own sanitized env from the engine (tools/privacy/git-plumbing.js does the same).
const { sanitizedGitEnv } = require('../tools/git-test-env');

const REPO_ROOT = path.resolve(__dirname, '..');
// The wrapper ships at <root>/scripts/ in the tools checkout and, because the export routes that
// directory into the bin dir, at <root>/<bin dir>/ in the OSS export -- so it is LOCATED, never
// spelled: the relative SPECIFIER below is the same walk in both layouts, and the export's path pass
// rewrites it. Every test below (and runScanner) goes through this one path.
const WRAPPER = require('../tools/check-private-data');
const SCANNER = require.resolve('../tools/check-private-data');
const PLANTED_TERM = 'zz' + 'plantedterm';
const USER_ROOT = '/Users/' + 'fixtureperson';

/**
 * The wrapper's engine specifier, resolved the way require() would: relative to the wrapper's own
 * directory, with an extensionless file spec extended to `.js`. Returns the real path, or null when
 * nothing is there -- the caller asserts against this tree's engine file.
 */
function resolveFromWrapper(wrapper, spec) {
  const base = path.resolve(path.dirname(wrapper), spec);
  const hit = [base, `${base}.js`, path.join(base, 'index.js')].find((candidate) => fs.existsSync(candidate));
  return hit === undefined ? null : fs.realpathSync(hit);
}

/** A throwaway tree under os.tmpdir(): never this checkout, never a fixture inside it. */
function tempTree(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-data-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  return root;
}

/** A leak tree: one local denylist term plus one home path, so a scan always has something to say. */
function leakTree(t) {
 // The denylist term is planted in a SCANNED file: the denylist file itself is the policy's own input and
 // is never a finding (tools/privacy/policy.js policyInputFiles).
  const root = tempTree(t, { 'leak.md': `the home is ${USER_ROOT}/ws/x\nand it names ${PLANTED_TERM}\n` });
  fs.writeFileSync(path.join(root, '.private-data-denylist'), `${PLANTED_TERM}\n`);
  return root;
}

function runScanner(t, root, args = []) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'private-data-root-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, [SCANNER, ...args], {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      PRIVATE_DATA_SCAN_ROOT: root,
      HOME: home,
 // The pinned gitleaks lives in the REAL user cache (user-level cache only).
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** Write `{ relative path: text }` under `root`, creating parent directories. */
function writeFiles(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
}

/**
 * A git WORK TREE under os.tmpdir(): `tracked` is committed, `untracked` is written afterwards and
 * never added. The scanner's DEFAULT source enumerates the git-tracked set, so a test of what the
 * default reads has to be a repository -- a bare directory has no tracked set to enumerate at all.
 */
function gitRepo(t, { tracked = {}, untracked = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-data-repo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...sanitizedGitEnv(),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...args) => {
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', env });
    assert.equal(result.status, 0, `git ${args.join(' ')} failed in the fixture repo:\n${result.stderr}`);
    return result.stdout;
  };
  git('init', '--quiet');
  writeFiles(root, tracked);
  if (Object.keys(tracked).length) git('add', '--', ...Object.keys(tracked));
 // --allow-empty: the "nothing is tracked" fixture is exactly the case under test.
  git('commit', '--quiet', '--allow-empty', '-m', 'fixture');
  writeFiles(root, untracked);
  return root;
}

test('SCAN_ROOT is PRIVATE_DATA_SCAN_ROOT when set, else this repository root', (t) => {
 // The default is resolved at load, so the in-process require pins it directly.
  assert.equal(WRAPPER.SCAN_ROOT, REPO_ROOT);

 // A child process is how the override is observed: the value is read once, when the module loads.
  const root = tempTree(t, { 'ok.md': 'nothing here\n' });
  const printed = spawnSync(process.execPath, [
    '-e', `process.env.PRIVATE_DATA_SCAN_ROOT = ${JSON.stringify(root)};`
      + ` process.stdout.write(require(${JSON.stringify(SCANNER)}).SCAN_ROOT);`,
  ], { encoding: 'utf8' });
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stdout, path.resolve(root));
});

test('a caller flag reaches the engine: --checks replaces the wrapper default', (t) => {
  const root = leakTree(t);
 // `--tree root` is the explicit PATH argument: this fixture is a bare temp directory, not a
 // checkout, so the wrapper's default (`--tracked`, the repository's git-tracked set) has no
 // repository to enumerate -- and a caller's own source flag is what the wrapper passes through.
  const run = runScanner(t, root, ['--tree', root, '--checks', 'terms', '--no-baseline']);

  assert.equal(run.status, 1, `the denylist term is still a leak\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /^\[privacy\] terms leak scanned=1 findings=1 review=0$/m);
  assert.equal(run.stdout.includes('home-path'), false,
    'only the check the caller asked for ran, so the home path was not reported');
});

test('the wrapper default CHECKS carries corpus-fp beside hashed-terms', () => {
  // The engine registers `corpus-fp` and an absent corpus leaves it a no-op (no finding, no
  // error), so the repository-level wrapper's default list can carry it without changing a verdict.
  const ids = WRAPPER.CHECKS.split(',');
  assert.ok(ids.includes('corpus-fp'), `corpus-fp missing from CHECKS: ${WRAPPER.CHECKS}`);
  assert.equal(ids[ids.indexOf('hashed-terms') + 1], 'corpus-fp', `corpus-fp must follow hashed-terms: ${WRAPPER.CHECKS}`);
});

test('--no-baseline is accepted and inert; --print-baseline prints no document', (t) => {
  const root = leakTree(t);
  fs.writeFileSync(path.join(root, ['.private-data', 'baseline.json'].join('-')),
    `${JSON.stringify({ version: 2, fingerprints: ['deadbeef'] }, null, 2)}\n`);

  const plain = runScanner(t, root, ['--tree', root]);
  const noBaseline = runScanner(t, root, ['--tree', root, '--no-baseline']);
  const printBaseline = runScanner(t, root, ['--tree', root, '--print-baseline']);

  for (const run of [noBaseline, printBaseline]) {
    assert.equal(run.status, plain.status, 'a retired flag changes no verdict');
    assert.equal(run.stdout, plain.stdout, 'a retired flag changes no report');
  }
  assert.equal(plain.status, 1, `nothing is suppressed by the stale baseline\n${plain.stdout}`);
  assert.equal(plain.stdout.includes('fingerprint'), false);
});

// ── the DEFAULT source: the git-tracked set (`git ls-files`) ─────────────────────────────────────
//
// `node tools/check-private-data.js` with no argument used to walk the FILESYSTEM, so it read
// every UNTRACKED file a worktree happened to carry (a scratch dir's snapshots, build output,
// local dumps) and its result depended on the operator's dirty tree rather than on what the
// repository contains. The default is now the git-tracked set, and `--tree DIR` is the explicit
// path argument for anything else (an export copy, a scratch tree, a directory that is not a
// checkout).
//
// Two properties are worth pinning, and neither is visible from the flag alone:
// * the SET asymmetry -- an untracked file is not part of what the repository contains, while the
// same tree scanned with the explicit path argument still reads it;
// * the EMPTY-TRACKED-SET trap the destination's CI already guards at the checkout
// (`.github/workflows/ci.yml`, "checkout is not empty": `git ls-files | wc -l` > 0). A tracked
// enumeration that produced nothing must read as UNMEASURED (exit 2), never as clean.

test('the default source is the git-tracked set: an untracked file is not read, and --tree still reads it', (t) => {
  const root = gitRepo(t, {
    tracked: { 'tracked.md': `the home is ${USER_ROOT}/ws/tracked\n` },
    untracked: { 'untracked.md': `the home is ${USER_ROOT}/ws/untracked\n` },
  });

  const byDefault = runScanner(t, root, ['--generic-only']);
  assert.equal(byDefault.status, 1, `the tracked file is still a leak\n${byDefault.stdout}${byDefault.stderr}`);
  assert.match(byDefault.stdout, /^\[privacy\] pii leak scanned=1 findings=1 /m,
    'exactly one file was read: the one the repository tracks');
  assert.equal(byDefault.stdout.includes('untracked.md'), false,
    'a file the repository does not track is not part of what it contains');

 // The explicit path argument is how a caller scans anything else -- here, the same directory with
 // the untracked file in it, which is what the default read before this change.
  const byTree = runScanner(t, root, ['--tree', root, '--generic-only']);
  assert.equal(byTree.status, 1, `--tree reads the untracked file too\n${byTree.stdout}${byTree.stderr}`);
  assert.match(byTree.stdout, /^untracked\.md:1 pii home-path$/m, '--tree reports the untracked file');
  assert.match(byTree.stdout, /^\[privacy\] pii leak scanned=2 findings=2 /m,
    '--tree reads both files: it is a filesystem walk, and it stays one');
});

test('a repository whose tracked set is empty is unmeasured, never clean', (t) => {
 // The CI guard behind this: "every scan below passes on an empty tree (0 files read is not a
 // leak), so a checkout that produced no files must fail here instead of reading as clean".
  const root = gitRepo(t, { untracked: { 'untracked.md': `the home is ${USER_ROOT}/ws/x\n` } });
  const run = runScanner(t, root, ['--generic-only']);

  assert.equal(run.status, 2, `0 files read is not a pass\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /0 files read/, 'the reason names the empty source');
  assert.match(run.stdout, /^\[privacy\] verdict unmeasured$/m, 'the verdict is unmeasured, not clean');
  assert.equal(run.stdout.includes('untracked.md'), false);
});

// ── the tree WALK (the `walkTree` section of the engine's 01-run-gitleaks part) ────────────────
//
// `node tools/check-private-data.js` with no argument scans THIS repository root, and a repository
// root is not a tidy tree: a worktree can carry a scratch export clone, one of which can hold a
// single very large subtree. The walk used to collect such a subtree with
// `out.push(...walkTree(root, repoPath))`, i.e. it handed the child's ENTIRE result to the argument
// list, and V8 refuses that as soon as the array is large enough -- `RangeError: Maximum call stack
// size exceeded`, the SAME message a runaway recursion raises for a reason that has nothing to do
// with depth. The pre-fix walk dies at a scratch dir at recursion DEPTH 2, while the deepest directory
// nesting in the tree is 13 -- so the walk was brought down by WIDTH, not by depth, and not by the
// symlink cycles the scratch clones carry (`Dirent#isDirectory()` is false for a symlink, so the
// walk never descends one; the second test below pins that). The walk is now a worklist of one
// cursor per OPEN directory, which costs no stack per entry.
//
// The regression pin below therefore runs the walk under an EXPLICIT small stack (`--stack-size=192`
// KB) rather than building a 150,000-entry fixture: the pre-fix walk needs ~8 bytes of stack per
// entry, so 40,000 entries are past a 192 KB stack by 1.6x, while on the DEFAULT ~1 MB stack the
// same failure needs somewhere between 100,000 entries (passes) and 150,000 (throws). A worklist
// walk is flat in the entry count and passes either way, and the small stack keeps the fixture (and
// this file's runtime) small.
const WIDE_ENTRIES = 40000;

/** `<bin dir>/<name>`, layout-probed (`tools/` here, `tools/` in the OSS export), never spelled. */
const ENGINE = binScript('privacy/scan.js', __dirname);
const WALK_PART = binScript('privacy/scan/parts/02-run-gitleaks.js', __dirname);

// Both walk tests run the engine in a CHILD, never in this process: the paths are layout-probed
// (`tools/` here, `tools/` in the OSS export), so requiring them here would be a computed require --
// which tests/dynamic-requires.json does not carry and this file must not add to.

test('the tree walk survives a subtree wider than the argument limit (spread regression)', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-data-wide-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wide = path.join(root, 'wide');
  fs.mkdirSync(wide);
  for (let index = 0; index < WIDE_ENTRIES; index += 1) {
    fs.writeFileSync(path.join(wide, `${String(index).padStart(6, '0')}.txt`), 'x');
  }
  const run = spawnSync(process.execPath, [
    '--stack-size=192',
    '-e',
    `require(${JSON.stringify(ENGINE)});`
      + ` process.stdout.write(String(require(${JSON.stringify(WALK_PART)}).walkTree(process.argv[1]).length));`,
    root,
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });

  assert.equal(run.status, 0,
    `the walk of a ${WIDE_ENTRIES}-entry directory exhausted the stack:\n${run.stderr}`);
  assert.equal(run.stdout, String(WIDE_ENTRIES), 'every entry was walked, none dropped');
});

test('the walk is name-sorted depth-first, prunes .git/node_modules, and never descends a link', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'private-data-walk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'a'));
  fs.writeFileSync(path.join(root, 'a', 'file.txt'), 'x');
  fs.writeFileSync(path.join(root, 'b.txt'), 'x');
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, '.git', 'planted.txt'), 'x');
  fs.mkdirSync(path.join(root, 'node_modules'));
  fs.writeFileSync(path.join(root, 'node_modules', 'planted.txt'), 'x');
 // A symlink CYCLE (`link -> ..`) and a symlink to a real directory: both are LEAVES, so neither
 // is descended -- the walk terminates on a cycle by construction, not by a depth budget.
  fs.symlinkSync('..', path.join(root, 'link'));
  fs.symlinkSync('a', path.join(root, 'dirlink'));

  const run = spawnSync(process.execPath, [
    '-e',
    `require(${JSON.stringify(ENGINE)});`
      + ` process.stdout.write(JSON.stringify(require(${JSON.stringify(WALK_PART)}).walkTree(process.argv[1])));`,
    root,
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });

  assert.equal(run.status, 0, `the walk failed:\n${run.stderr}`);
  assert.deepEqual(JSON.parse(run.stdout),
    ['a/file.txt', 'b.txt', 'dirlink', 'link'],
    'sorted depth-first, pruned by name, one path per non-directory entry');
});

test('the wrapper resolves its engine specifier to this tree\'s real engine file', () => {
 // The wrapper writes a specifier relative to ITSELF (`../tools/privacy/cli` here, `./privacy/cli`
 // at the export's tools/check-private-data.js), so pinning either spelling makes the test a
 // function of one layout. Assert the intent: the specifier the wrapper writes, resolved from the
 // wrapper's OWN directory, is the engine file this tree really has.
  assert.ok(SCANNER, 'the check-private-data wrapper resolves from this file');
  const text = fs.readFileSync(SCANNER, 'utf8');
  assert.equal(/require\('\.\.\/\.\.\//.test(text), false, 'no walk above the repository root');
  const specs = [...text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]);
  const spec = specs.find((candidate) => candidate.endsWith('/privacy/cli'));
  assert.ok(spec, `the wrapper requires the privacy engine (specifiers: ${specs.join(', ')})`);

  const engine = binScript('privacy/cli.js', __dirname);
  assert.equal(resolveFromWrapper(SCANNER, spec), fs.realpathSync(engine),
    `require('${spec}') from ${SCANNER} must resolve to the engine ${engine}`);
 // And the engine module really is what the wrapper delegates to, in this checkout.
  assert.equal(typeof WRAPPER.main, 'function');
});
