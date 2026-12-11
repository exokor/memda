'use strict';
// @test-inputs: ../tools/person-name-lint.js ../tools/git-test-env.js

// Integration tier for tools/person-name-lint.js. Every fixture is a real, index-backed git repo
// in a temp dir (the lint enumerates with `git ls-files` / `git diff --cached`), so the scope
// rules, the tokenizer and the staged/tree modes are exercised end to end. No real HOME is read
// and every git spawn goes through tools/git-test-env.js.
//
// The planted names are OBVIOUSLY synthetic: `Quorra` is fictional, and the pair is assembled
// from two string fragments so this file's own literals are not themselves a "First Last" pair
// (this file is in the lint's own scope: it is a *.test.js).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { binScript } = require('../packages/shared/repo-root');
const { sanitizedGitEnv } = require('../tools/git-test-env');

const LINT = binScript('person-name-lint.js', __dirname);

// Assembled, so this test file itself carries no adjacent "First Last" literal.
const SYNTH = ['Quorra', 'Lindqvist'].join(' ');
const PLACEHOLDER = ['Alice', 'Example'].join(' ');
const STOP_PHRASE = ['Will', 'Update'].join(' ');

const tmpRoots = [];
after(() => { for (const dir of tmpRoots) fs.rmSync(dir, { recursive: true, force: true }); });

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, { cwd, env: sanitizedGitEnv(), encoding: 'utf8', ...opts });
}

function writeFiles(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
}

/** A real index-backed fixture repo; files are written and staged (a commit is added only when asked). */
function makeRepo(files, { commit = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'person-name-')));
  tmpRoots.push(root);
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'fixture@example.com']);
  git(root, ['config', 'user.name', 'Fixture']);
  writeFiles(root, files);
  git(root, ['add', '-A']);
  if (commit) git(root, ['commit', '-q', '-m', 'seed']);
  return root;
}

function runLint(root, args = []) {
  const result = spawnSync(process.execPath, [LINT, '--root', root, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function jsonLine(stdout) {
  return JSON.parse(stdout.trim().split('\n').pop());
}

// ---------------------------------------------------------------------------------------------

test('--staged refuses a staged fixture carrying a name, and prints no name', () => {
  const root = makeRepo({ 'tests/fixtures/person.json': JSON.stringify({ name: SYNTH }) });
  const run = runLint(root, ['--staged']);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /tests\/fixtures\/person\.json:1 person-name col \d+/);
  assert.doesNotMatch(run.stdout, /Quorra/);
  assert.doesNotMatch(run.stdout, /Lindqvist/);
});

test('an allowlisted placeholder pair passes', () => {
  const root = makeRepo({
    'tests/fixtures/placeholder.json': JSON.stringify({ name: PLACEHOLDER }),
    'lint/person-name.allow.json': JSON.stringify({
      placeholders: [PLACEHOLDER, 'John Doe'],
      paths: [],
    }),
  });
  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /\[person-name\] clean/);
});

test('the stop-listed pair `Will Update` passes', () => {
  const root = makeRepo({ 'tests/fixtures/notes.txt': `${STOP_PHRASE} the checklist\n` });
  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('a CamelCase identifier (no separating space) passes', () => {
  const root = makeRepo({
    'tests/fixtures/code.js': `const PersonName = 1;\nconst quorraLindqvist = 2;\nconst cfg = { QuorraLindqvist: 3 };\n`,
  });
  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('a pair in a .js comment and in a string literal hits, but plain code does not', () => {
  const root = makeRepo({
    'tests/fixtures/units.test.js': [
      `// written by ${SYNTH}`,
      `const author = ${JSON.stringify(SYNTH)};`,
      `const QuorraLindqvist = compute();`,
      `export default QuorraLindqvist;`,
      '',
    ].join('\n'),
  });
  const run = runLint(root, ['--tree', '--json']);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  const summary = jsonLine(run.stdout);
  const lines = summary.findings.map((f) => f.line).sort((a, b) => a - b);
  assert.deepEqual(lines, [1, 2], 'comment line 1 and string line 2 hit; plain code lines 3-4 do not');
});

test('ANSI-wrapped text still hits', () => {
  const root = makeRepo({
    'tests/fixtures/capture.ansi': `\u001b[31m${SYNTH}\u001b[0m said hello\r\n`,
  });
  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.doesNotMatch(run.stdout, /Quorra/);
});

test('a malformed allowlist is a could-not-judge failure (exit 2)', () => {
  const root = makeRepo({
    'tests/fixtures/person.json': JSON.stringify({ name: SYNTH }),
    'lint/person-name.allow.json': '{ this is not json',
  });
  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.match(run.stderr, /could not judge/);
});

test('an allowlist path entry needs a reason of at least 20 characters', () => {
  const root = makeRepo({
    'tests/fixtures/person.json': JSON.stringify({ name: SYNTH }),
    'lint/person-name.allow.json': JSON.stringify({
      placeholders: [],
      paths: [{ path: 'tests/fixtures/person.json', reason: 'too short' }],
    }),
  });
  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /allowlist-invalid/);
});

test('a valid allowlist path entry exempts the whole file', () => {
  const root = makeRepo({
    'tests/fixtures/person.json': JSON.stringify({ name: SYNTH }),
    'lint/person-name.allow.json': JSON.stringify({
      placeholders: [],
      paths: [{ path: 'tests/fixtures/person.json', reason: 'a hand-built fixture approved by review' }],
    }),
  });
  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('--tree exits 1 on a finding; --json carries verdict and per-rule counts', () => {
  const root = makeRepo({ 'tests/golden/greeting.txt': `hello ${SYNTH}\n` });
  const run = runLint(root, ['--tree', '--json']);

  assert.equal(run.status, 1, run.stdout + run.stderr);
  const summary = jsonLine(run.stdout);
  assert.equal(summary.verdict, 'findings');
  assert.equal(summary.counts.byRule['person-name'], 1);
  assert.equal(summary.findings[0].path, 'tests/golden/greeting.txt');
});

test('--staged judges the index only: an unstaged bad file is invisible', () => {
  const root = makeRepo({ 'seed.txt': 'seed\n' }, { commit: true });
  fs.mkdirSync(path.join(root, 'tests/fixtures'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests/fixtures/staged.json'), JSON.stringify({ name: SYNTH }));
  git(root, ['add', 'tests/fixtures/staged.json']);
  fs.writeFileSync(path.join(root, 'tests/fixtures/unstaged.json'), JSON.stringify({ name: SYNTH }));

  const run = runLint(root, ['--staged']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /staged\.json:1 person-name/);
  assert.doesNotMatch(run.stdout, /unstaged\.json/);
});

test('--staged honours GIT_INDEX_FILE', () => {
  const root = makeRepo({ 'seed.txt': 'seed\n' }, { commit: true });
  const altIndex = path.join(root, '.git', 'alt-index');
  fs.copyFileSync(path.join(root, '.git', 'index'), altIndex);
  fs.mkdirSync(path.join(root, 'tests/fixtures'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tests/fixtures/alt.json'), JSON.stringify({ name: SYNTH }));
  git(root, ['add', 'tests/fixtures/alt.json'], { env: { ...sanitizedGitEnv(), GIT_INDEX_FILE: altIndex } });

  const clean = runLint(root, ['--staged']); // the real index has no such file
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);

  const result = spawnSync(process.execPath, [LINT, '--root', root, '--staged'], {
    encoding: 'utf8',
    env: { ...sanitizedGitEnv(), GIT_INDEX_FILE: altIndex },
  });
  assert.equal(result.status, 1, result.stdout + (result.stderr || ''));
  assert.match(result.stdout || '', /alt\.json:1 person-name/);
});

test('out-of-scope files are ignored', () => {
  const root = makeRepo({
    'src/person.json': JSON.stringify({ name: SYNTH }),
    'tests/helpers/helper.js': `exports.name = ${JSON.stringify(SYNTH)};\n`,
    'tools/fixtures/x.json': JSON.stringify({ name: SYNTH }),
  });
  const run = runLint(root, ['--tree']);

  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test('a bad --rev is a could-not-judge failure (exit 2)', () => {
  const root = makeRepo({ 'tests/fixtures/clean.json': '{}\n' });
  const run = runLint(root, ['--tree', '--rev', 'no-such-ref-zzz']);
  assert.equal(run.status, 2, run.stdout + run.stderr);
});

test('`Smith` alone as a code identifier does not fire without a given-name partner', () => {
  const root = makeRepo({
    'tests/fixtures/ids.js': `const Smith = 1;\nconst smithHelper = Smith;\n`,
  });
  const run = runLint(root, ['--tree']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
});
