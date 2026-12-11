'use strict';
// @test-inputs: ../tools/real-life-lint.js ../tools/real-life-terms.js ../tools/person-name-lint.js ../tools/git-test-env.js

// Integration tier for tools/real-life-lint.js. The staged/index contract and the --write-baseline
// ratchet need a real, index-backed git repo, so each case builds a throwaway repo under os.tmpdir()
// and spawns the real CLI and real `git` (through tools/git-test-env.js). The behaviour pinned here:
//   * `--staged` reads the INDEX (`GIT_INDEX_FILE` honoured), so a staged violation still reports
//     after the working copy is edited to a clean version;
//   * `--write-baseline` bootstraps when the file is absent, and otherwise refuses to GROW the
//     baseline, leaving it byte-identical.
//
// Every trigger is SYNTHETIC and built at RUN TIME (a name pair from the shipped lists), so no
// rule-shaped literal sits in this file.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const nameLint = require('../tools/person-name-lint.js');
const terms = require('../tools/real-life-terms.js');

const LINT = binScript('real-life-lint.js', __dirname);

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

function git(cwd, args, env = sanitizedGitEnv()) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** A repo with a base commit; the caller stages whatever it wants next. */
function makeRepo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'real-life-staged-')));
  tmpRoots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  write(root, 'README.md', 'fixture base\n');
  git(root, ['add', 'README.md']);
  git(root, ['commit', '-q', '--no-verify', '-m', 'base']);
  return root;
}

function runLint(root, args = [], env = {}) {
  const result = spawnSync(process.execPath, [LINT, '--root', root, ...args], {
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), ...env },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** A "Given Surname" pair built at run time from the shipped lists. */
function syntheticNamePair() {
  const given = nameLint.loadWords(nameLint.GIVEN_NAMES_FILE);
  const surnames = nameLint.loadWords(nameLint.SURNAMES_FILE);
  const cap = (w) => w[0].toUpperCase() + w.slice(1);
  for (const g of given) {
    for (const s of surnames) {
      if (nameLint.STOP_WORDS.has(g) || nameLint.STOP_WORDS.has(s)) continue;
      const G = cap(g);
      const S = cap(s);
      if (nameLint.pairFires(given, surnames, G, S)) return [G, S];
    }
  }
  throw new Error('no synthetic name pair found');
}

test('--staged judges the staged content even after the working copy is clean', () => {
  const root = makeRepo();
  const [G, S] = syntheticNamePair();
  write(root, 'tests/fixtures/viol.txt', `${G} ${S}\n`);
  git(root, ['add', 'tests/fixtures/viol.txt']);
  // The working copy is edited to a clean version; the index still holds the violation.
  write(root, 'tests/fixtures/viol.txt', 'nothing to see here\n');

  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^tests\/fixtures\/viol\.txt:1 real-life people col \d+/m);
  assert.equal(`${run.stdout}${run.stderr}`.includes(`${G} ${S}`), false, 'the report printed the value');
});

test('--staged honours GIT_INDEX_FILE', () => {
  const root = makeRepo();
  const [G, S] = syntheticNamePair();
  const altIndex = path.join(root, '.git', 'alt-index');
  fs.copyFileSync(path.join(root, '.git', 'index'), altIndex);
  write(root, 'tests/fixtures/alt.txt', `${G} ${S}\n`);
  git(root, ['add', 'tests/fixtures/alt.txt'], { ...sanitizedGitEnv(), GIT_INDEX_FILE: altIndex });

  const clean = runLint(root, ['--staged']);
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);

  const run = runLint(root, ['--staged'], { GIT_INDEX_FILE: altIndex });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^tests\/fixtures\/alt\.txt:1 real-life people col \d+/m);
});

test('--write-baseline bootstraps when absent and refuses to grow when present', () => {
  const root = makeRepo();
  const [G, S] = syntheticNamePair();
  write(root, 'tests/fixtures/viol.txt', `${G} ${S}\n`);
  git(root, ['add', 'tests/fixtures/viol.txt']);
  git(root, ['commit', '-q', '--no-verify', '-m', 'add violation']);
  const baselinePath = path.join(root, 'lint', 'real-life-baseline.json');

  // Bootstrap: the file is absent, so --write-baseline writes it.
  const boot = runLint(root, ['--write-baseline']);
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);
  assert.ok(fs.existsSync(baselinePath), 'baseline written on bootstrap');
  const written = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  assert.equal(written.version, 1);
  assert.equal(written.files['tests/fixtures/viol.txt'].people, 1);

  // A second violation grows the tree; --write-baseline must refuse and leave the file byte-identical.
  const before = fs.readFileSync(baselinePath, 'utf8');
  write(root, 'tests/fixtures/viol2.txt', `${G} ${S}\n`);
  git(root, ['add', 'tests/fixtures/viol2.txt']);
  git(root, ['commit', '-q', '--no-verify', '-m', 'add second violation']);

  const grow = runLint(root, ['--write-baseline']);
  assert.equal(grow.status, 1, grow.stdout + grow.stderr);
  assert.match(grow.stderr, /refuses to grow the baseline/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before, 'the baseline file was left byte-identical');
});

test('--tree exits 0 on a tree whose counts are within the baseline', () => {
  const root = makeRepo();
  const [G, S] = syntheticNamePair();
  write(root, 'tests/fixtures/viol.txt', `${G} ${S}\n`);
  git(root, ['add', 'tests/fixtures/viol.txt']);
  git(root, ['commit', '-q', '--no-verify', '-m', 'add violation']);
  const boot = runLint(root, ['--write-baseline']);
  assert.equal(boot.status, 0, boot.stdout + boot.stderr);

  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\[real-life\] clean/);
});

/** Build a scratch private terms file (in process) with one synthetic place phrase; returns its path. */
async function buildPrivateTerms(root, phrase) {
  const seed = path.join(root, 'private-seed.txt');
  fs.writeFileSync(seed, `${phrase}\n`);
  const out = path.join(root, 'private-terms.json');
  const io = { out: '', err: '', write(t) { this.out += t; }, error(t) { this.err += t; } };
  const code = await terms.run(['refresh', '--seed', `place=${seed}`, '--out', out], io);
  assert.equal(code, 0, io.out + io.err);
  return out;
}

test('a staged ADDED line with a private term fires one private row and never spells the term', async () => {
  const root = makeRepo();
  const privateFile = await buildPrivateTerms(root, 'Walrusville');
  write(root, 'tests/fixtures/priv.txt', 'lives in Walrusville\n');
  git(root, ['add', 'tests/fixtures/priv.txt']);

  const run = runLint(root, ['--staged'], { REAL_LIFE_TERMS_FILE: privateFile });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  const rows = run.stdout.split('\n').filter((line) => / real-life private col \d+/.test(line));
  assert.equal(rows.length, 1, run.stdout);
  assert.equal(`${run.stdout}${run.stderr}`.includes('Walrusville'), false, 'the report printed the value');
});

test('the same private term on an UNCHANGED line of a modified file does not fire', async () => {
  const root = makeRepo();
  const privateFile = await buildPrivateTerms(root, 'Walrusville');
  // Commit a file whose line 1 holds the term, then append a clean line: only the appended line is added.
  write(root, 'tests/fixtures/mod.txt', 'lives in Walrusville\nkeep\n');
  git(root, ['add', 'tests/fixtures/mod.txt']);
  git(root, ['commit', '-q', '--no-verify', '-m', 'add the term on an unchanged line']);
  write(root, 'tests/fixtures/mod.txt', 'lives in Walrusville\nkeep\nplus a new clean line\n');
  git(root, ['add', 'tests/fixtures/mod.txt']);

  const run = runLint(root, ['--staged'], { REAL_LIFE_TERMS_FILE: privateFile });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.stdout.split('\n').some((line) => / real-life private col \d+/.test(line)), false, run.stdout);
});
