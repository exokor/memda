'use strict';
// The run-first ORDERING primitives.
//
// * `partitionRunFirst(files, firstList)` -- the stable partition applied right
// after the LPT sort in tools/test-process-launcher.js. It only ever reorders: the
// output is asserted to be a permutation of the input, so a file can never be
// silently dropped from a run (a bug surfaces as the coded throw below).
// * the bundle rule: a unit-tier bundle holding ANY first file is ordered before
// bundles that hold none (one rule, because a bundle spec is keyed by every
// member).
// * tools/run-first-list.js -- the pure list BUILDER (impact-selected tests, then
// recent flake files, de-duplicated). It never decides what runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const launcher = require('../tools/test-process-launcher.js');
const runFirstList = require('../tools/run-first-list.js');
const { binScript, resolveAgentDir } = require('../packages/shared/repo-root.js');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout.js');

// This checkout, and the two project directories the fixture repo models -- read off
// the layout table (tools/lib-repo-layout.js) and the agent resolver (packages/shared/repo-root.js)
// so this file spells no layout name of its own: the OSS export moves
// packages/ctm/ -> packages/ctm/ and packages/agent/ -> packages/agent/.
const REPO_ROOT = path.join(__dirname, '..');
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const AGENT_DIR = path.relative(REPO_ROOT, resolveAgentDir(REPO_ROOT));
// The flake store keys a row by PROJECT id (`ctm` / `memda`), never by directory --
// the id comes off the same table so neither is written down here.
const CTM_PROJECT = NAME_TO_PROJECT.get(CTM_DIR);
const AGENT_PROJECT = NAME_TO_PROJECT.get(AGENT_DIR);

const ROOT = '/repo';
const FILES = ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js'];

test('partitionRunFirst: no first list (or an empty one) keeps the input order', () => {
  assert.deepEqual(launcher.partitionRunFirst(FILES, [], { rootDir: ROOT }), FILES);
  assert.deepEqual(launcher.partitionRunFirst(FILES, undefined, { rootDir: ROOT }), FILES);
  assert.deepEqual(launcher.partitionRunFirst([], ['tests/a.test.js'], { rootDir: ROOT }), []);
});

test('partitionRunFirst: named files come first IN firstList order, the rest keep theirs', () => {
 // Named in the reverse of their input order: the output follows firstList, not the input.
  assert.deepEqual(
    launcher.partitionRunFirst(FILES, ['tests/d.test.js', 'tests/a.test.js'], { rootDir: ROOT }),
    ['tests/d.test.js', 'tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js'],
  );
 // Relative order inside each part is what is stable: firstList's own
 // order up front, the LPT order of everything else behind it.
  assert.deepEqual(
    launcher.partitionRunFirst(FILES, ['tests/c.test.js'], { rootDir: ROOT }),
    ['tests/c.test.js', 'tests/a.test.js', 'tests/b.test.js', 'tests/d.test.js'],
  );
});

test('partitionRunFirst: names that are not in the input are ignored, never invented', () => {
  assert.deepEqual(
    launcher.partitionRunFirst(FILES, ['tests/absent.test.js'], { rootDir: ROOT }),
    FILES,
  );
  assert.deepEqual(
    launcher.partitionRunFirst(FILES, ['tests/absent.test.js', 'tests/b.test.js'], { rootDir: ROOT }),
    ['tests/b.test.js', 'tests/a.test.js', 'tests/c.test.js', 'tests/d.test.js'],
  );
});

// A fixed-seed property test: whatever the shuffle and the first list, the output is
// a permutation of the input, the first part is exactly the firstList ∩ input in
// firstList order, and the rest is exactly the input's own order minus that part.
test('partitionRunFirst: a permutation for random inputs (fixed seed)', () => {
  let seed = 20261130;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const shuffle = (values) => [...values].sort(() => rnd() - 0.5);
  for (let round = 0; round < 200; round += 1) {
    const all = Array.from({ length: 1 + Math.floor(rnd() * 9) }, (_, n) => `tests/f${n}.test.js`);
    const input = shuffle(all);
    const firstList = shuffle(all).filter(() => rnd() < 0.5);
    const output = launcher.partitionRunFirst(input, firstList, { rootDir: ROOT });
    assert.deepEqual([...output].sort(), [...input].sort(), `round ${round}: output must be a permutation`);
    const firstPart = firstList.filter((file) => input.includes(file));
    assert.deepEqual(output.slice(0, firstPart.length), firstPart, `round ${round}: first part is firstList order`);
    assert.deepEqual(
      output.slice(firstPart.length),
      input.filter((file) => !firstPart.includes(file)),
      `round ${round}: the rest keeps its own order`,
    );
  }
});

// The guard itself, on the failure path it exists for: a partition that lost or
// duplicated a file must throw a coded error instead of quietly running a smaller
// suite.
test('assertRunFirstPermutation: a forced drop (or duplicate) throws the coded error', () => {
  assert.throws(
    () => launcher.assertRunFirstPermutation(['a', 'b'], ['a']),
    (error) => error.code === 'RUN_FIRST_NOT_A_PERMUTATION' && /not a permutation/.test(error.message),
  );
  assert.throws(
    () => launcher.assertRunFirstPermutation(['a'], ['a', 'a']),
    (error) => error.code === 'RUN_FIRST_NOT_A_PERMUTATION',
  );
  assert.equal(launcher.runFirstPermutationError(['a'], ['a']).code, 'RUN_FIRST_NOT_A_PERMUTATION');
 // ...and the same output is accepted when it really is a permutation.
  assert.doesNotThrow(() => launcher.assertRunFirstPermutation(['a', 'b'], ['b', 'a']));
});

test('partitionRunFirst: a bundle holding a first file goes before bundles that hold none', () => {
  const bundles = [
    { bundle: { id: 'b1', files: ['tests/x.test.js', 'tests/y.test.js'] } },
    { bundle: { id: 'b2', files: ['tests/z.test.js', 'tests/w.test.js'] } },
    { bundle: { id: 'b3', files: ['tests/plain.test.js'] } },
  ];
  const output = launcher.partitionRunFirst(bundles, ['tests/z.test.js'], { rootDir: ROOT });
  assert.deepEqual(output.map((spec) => spec.bundle.id), ['b2', 'b1', 'b3']);
 // Two first files in two different bundles: firstList order decides which bundle leads.
  const both = launcher.partitionRunFirst(bundles, ['tests/w.test.js', 'tests/y.test.js'], { rootDir: ROOT });
  assert.deepEqual(both.map((spec) => spec.bundle.id), ['b2', 'b1', 'b3']);
 // Nothing named: the input order is untouched.
  assert.deepEqual(
    launcher.partitionRunFirst(bundles, ['tests/none.test.js'], { rootDir: ROOT }).map((spec) => spec.bundle.id),
    ['b1', 'b2', 'b3'],
  );
});

// The one compositor a suite calls: LPT first, then the run-first partition on top.
// runSuite delegates to it, so this is the wiring its own dispatch test exercises.
test('orderFilesForRun: LPT order, then the run-first partition on top of it', () => {
  const durations = { 'tests/a.test.js': 1000, 'tests/b.test.js': 3000, 'tests/c.test.js': 2000 };
 // tests/d.test.js is unmeasured -> the tier median (2000) -> ties with c, alphabetical.
  const lpt = ['tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js', 'tests/a.test.js'];
  assert.deepEqual(launcher.orderFilesForRun(FILES, ROOT, durations), lpt, 'no list: exactly the LPT order');
  assert.deepEqual(
    launcher.orderFilesForRun(FILES, ROOT, durations, { runFirstFiles: ['tests/a.test.js'] }),
    ['tests/a.test.js', 'tests/b.test.js', 'tests/c.test.js', 'tests/d.test.js'],
    'the named file leads the LPT order',
  );
 // ...and it is exactly the composition, never a second ordering rule.
  assert.deepEqual(
    launcher.orderFilesForRun(FILES, ROOT, durations, { unknownMs: 0, runFirstFiles: ['tests/d.test.js', 'tests/b.test.js'] }),
    launcher.partitionRunFirst(
      launcher.orderFilesLongestFirst(FILES, ROOT, durations, { unknownMs: 0 }),
      ['tests/d.test.js', 'tests/b.test.js'], { rootDir: ROOT },
    ),
  );
});

// ---------------------------------------------------------------------------
// tools/run-first-list.js on a temp git repo fixture.
// ---------------------------------------------------------------------------

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function writeFile(root, rel, body) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, body);
}

// A minimal repo of the real shape: the layout table classifies a directory by
// name, so `packages/ctm/` + `packages/agent/` are the two projects the impact
// graph and the flake store are keyed by.
function fixtureRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-first-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'run-first-list@example.invalid']);
  git(dir, ['config', 'user.name', 'run-first-list fixture']);
  writeFile(dir, `${CTM_DIR}/lib/thing.js`, "'use strict';\nmodule.exports = { value: 1 };\n");
  writeFile(dir, `${CTM_DIR}/tests/thing.test.js`, "'use strict';\nrequire('../lib/thing.js');\n");
  writeFile(dir, `${CTM_DIR}/lib/other.js`, "'use strict';\nmodule.exports = { value: 2 };\n");
  writeFile(dir, `${CTM_DIR}/tests/other.test.js`, "'use strict';\nrequire('../lib/other.js');\n");
  writeFile(dir, `${AGENT_DIR}/tests/w.test.js`, "'use strict';\n");
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).trim();
  writeFile(dir, `${CTM_DIR}/lib/thing.js`, "'use strict';\nmodule.exports = { value: 11 };\n");
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'head']);
  return { dir, base };
}

test('run-first-list: a changed source file\'s test is listed first', (t) => {
  const { dir, base } = fixtureRepo(t);
  assert.deepEqual(runFirstList.gitChangedFiles(dir, base, 'HEAD'), [`${CTM_DIR}/lib/thing.js`]);
  assert.deepEqual(
    runFirstList.selectedImpactedTests(dir, [`${CTM_DIR}/lib/thing.js`]),
    [`${CTM_DIR}/tests/thing.test.js`],
  );
  const list = runFirstList.buildRunFirstList(dir, base, { head: 'HEAD', storePath: path.join(dir, 'absent.jsonl') });
  assert.equal(list[0], `${CTM_DIR}/tests/thing.test.js`, 'the impacted test leads the list');
});

test('run-first-list: recent flake files follow the impacted ones, de-duplicated, 14-day window', (t) => {
  const { dir, base } = fixtureRepo(t);
  const store = path.join(dir, 'flake-events.jsonl');
  const now = Date.parse('2026-11-30T12:00:00.000Z');
  const row = (daysAgo, project, file, extra = {}) => JSON.stringify({
    ts: new Date(now - daysAgo * 24 * 60 * 60 * 1000).toISOString(), project, file, test: 'x', kind: 'flaky', ...extra,
  });
  fs.writeFileSync(store, [
    row(2, 'ctm', 'tests/other.test.js'),
    row(1, AGENT_PROJECT, 'tests/w.test.js'),
    row(20, 'ctm', 'tests/old.test.js'), // outside the window
    row(1, 'ctm', null), // a bundle burst row names no file
    row(1, 'ctm', 'tests/thing.test.js'), // already impacted -> de-duplicated
 // Historical rows whose own run root differed from the checkout root carry the
 // project directory already (or escape it): both are normalized/dropped, never
 // emitted twice or as a `..` path no runner can match.
    row(1, CTM_PROJECT, `${CTM_DIR}/tests/other.test.js`),
    row(1, 'ctm', '../tests-integration/stabilization-lint.test.js'),
    '', // trailing blank line
  ].join('\n'));

 // recentFlakeTests sorts its repo-relative paths, and the sort order of the two PROJECT
 // directories is the tree's own business (the export spells the agent `packages/agent`,
 // which sorts before `packages/ctm`; the tools tree's `packages/memda` sorted after it).
 // Sort the expectation the same way so the assertion pins the SET, the dedup and the
 // window, never one tree's directory names.
  const flakes = [`${CTM_DIR}/tests/other.test.js`, `${CTM_DIR}/tests/thing.test.js`, `${AGENT_DIR}/tests/w.test.js`].sort();
  assert.deepEqual(runFirstList.recentFlakeTests(dir, { now, storePath: store }), flakes);
  const list = runFirstList.buildRunFirstList(dir, base, { head: 'HEAD', now, storePath: store });
  assert.deepEqual(list, [`${CTM_DIR}/tests/thing.test.js`, ...flakes.filter((f) => f !== `${CTM_DIR}/tests/thing.test.js`)]);
  assert.equal(list.length, new Set(list).size, 'de-duplicated');
});

test('run-first-list: an unknown revision and a missing --base are errors, never an empty list', (t) => {
  const { dir } = fixtureRepo(t);
  assert.throws(() => runFirstList.gitChangedFiles(dir, 'no-such-rev', 'HEAD'),
    /git diff no-such-rev\.\.\.HEAD failed: fatal: ambiguous argument/);
  assert.throws(() => runFirstList.parseArgs(['--root', dir]), /usage: node tools\/run-first-list\.js/);
 // The CLI turns that into a non-zero exit with one line on stderr.
  const result = spawnSync(process.execPath, [binScript('run-first-list.js', __dirname)], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /\[run-first-list\] usage: node tools\/run-first-list\.js/);
});

test('run-first-list: --out writes the list, a missing --base is a usage error', (t) => {
  const { dir, base } = fixtureRepo(t);
  const out = path.join(dir, 'nested', 'run-first.txt');
  const previousXdg = process.env.XDG_CACHE_HOME;
 // main() reads flakeStorePath() when no store is injected: point it at the fixture
 // so the machine's own store is never read.
  process.env.XDG_CACHE_HOME = path.join(dir, 'cache');
  try {
    assert.equal(runFirstList.main(['--root', dir, '--base', base, '--head', 'HEAD', '--out', out]), 0);
    assert.equal(fs.readFileSync(out, 'utf8'), `${CTM_DIR}/tests/thing.test.js\n`);
    assert.throws(() => runFirstList.parseArgs(['--root', dir]), /usage: node tools\/run-first-list\.js/);
    assert.throws(() => runFirstList.parseArgs(['--nope']), /Unknown argument: --nope/);
    assert.throws(() => runFirstList.parseArgs(['--base']), /Expected a value after --base\./);
  } finally {
    if (previousXdg === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previousXdg;
  }
});
