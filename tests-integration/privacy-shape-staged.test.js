'use strict';

// @test-inputs: ../tools/privacy/cli.js ../tools/privacy/shape-rules.js

// The `shape` check at the SUPPORTED entry point -- `cli.js scan --staged`, the command the
// destination branch of the pre-commit hook runs. Integration tier: the fixture is a throwaway git
// repo that carries a COPY of tools/privacy, and every case spawns git and the real CLI.
//
// The behaviour this pins: in a staged (or `--changed-from`) run the engine judges ADDED lines only,
// so a dated reference that was already committed is not this commit's problem, while a newly added
// one is refused; and a `rank` hit is advisory, travels in the JSON `rank` list, and never moves the
// verdict. No case needs the gitleaks binary -- this check reads text, not credentials.
//
// EVERY value here is SYNTHETIC and built at run time: the dates are assembled from parts, so no
// rule-shaped literal sits in this file and nothing reproduces a real document or event.

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binScript, binDirName } = require('../packages/shared/repo-root');

// This directory is `tools/` here and `tools/` in an export (tools/layout-literal-lint): the ONE
// resolver owns that name, so the fixture copies the engine to the same relative place an export
// keeps it, and every fixture path is spelled through it rather than as a literal.
const BIN_DIR_NAME = binDirName(__dirname);
const ENGINE_SRC = path.dirname(binScript('privacy/cli.js', __dirname));

/** A synthetic ISO date assembled from parts, so the literal pattern never sits in this file. */
const iso = (year, month, day) => [year, month, day].join('-');
/** Join parts into one string. */
const L = (...parts) => parts.join('');

/** A scratch git repo holding a copy of tools/privacy. Removed after the test. */
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shape-staged-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(ENGINE_SRC, path.join(root, BIN_DIR_NAME, 'privacy'), { recursive: true });
  return root;
}

/** A hermetic git environment: the fixture's own identity, never the host's. */
function gitEnv() {
  return {
    ...sanitizedGitEnv(),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
}

function git(cwd, args, env) {
  return cp.execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

function writeFile(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function appendFile(root, rel, content) {
  fs.appendFileSync(path.join(root, rel), content);
}

/** A git repo with one committed base file, so `--staged` reads a real index against a real HEAD. */
function initRepo(root, env) {
  fs.mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main'], env);
  writeFile(root, 'README.md', 'fixture base\n');
  git(root, ['add', 'README.md'], env);
  git(root, ['commit', '--no-verify', '-m', 'base'], env);
}

function cliPath(root) {
  return path.join(root, BIN_DIR_NAME, 'privacy', 'cli.js');
}

/** The destination branch of the hook's own command line. `checks === null` omits `--checks`. */
function runScan(root, env, checks, extraEnv = {}) {
  const jsonFile = path.join(root, 'report.json');
  const args = [cliPath(root), 'scan', '--staged', '--repo', root];
  if (checks !== null) args.push('--checks', checks);
  args.push('--generic-only', '--source', 'dest', '--json', jsonFile);
  const run = cp.spawnSync(process.execPath, args, { cwd: root, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  let report = null;
  if (fs.existsSync(jsonFile)) report = JSON.parse(fs.readFileSync(jsonFile, 'utf8'));
  return { run, report };
}

const hasCheck = (report, id) => Object.prototype.hasOwnProperty.call(report.checks, id);

test('a newly added dated comment is a leak at the command line', (t) => {
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  const date = iso('2025', '06', '15');
  writeFile(root, 'src/new.js', `// released ${date}\nexport const a = 1;\n`);
  git(root, ['add', 'src/new.js'], env);

  const { run, report } = runScan(root, env, 'shape');

  assert.equal(run.status, 1, `expected a leak\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /^\[privacy\] shape leak scanned=\d+ findings=\d+/m);
  assert.match(run.stdout, /^src\/new\.js:1 shape shape:comment-iso-date$/m,
    'the finding names the path, line, check and rule -- and nothing else');
  assert.match(run.stdout, /\[privacy\] verdict leak$/m);
  // The printed report names the location, never the matched characters.
  assert.equal(`${run.stdout}${run.stderr}`.includes(date), false, 'the report printed the value');

  const finding = report.checks.shape.findings.find((entry) => entry.path === 'src/new.js');
  assert.ok(finding, 'the report names the carrier');
  assert.equal(finding.rule, 'shape:comment-iso-date');
  assert.equal(finding.severity, 'error');
  assert.equal(finding.line, 1);
  assert.match(finding.valueSha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(finding).includes(date), false, 'no report field carries the value');
});

test('a dated reference already committed is not judged', (t) => {
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  const date = iso('2025', '06', '15');
  // Commit the dated reference, then stage an unrelated NEW file: the old line is not this commit.
  writeFile(root, 'src/legacy.js', `// released ${date}\nexport const a = 1;\n`);
  git(root, ['add', 'src/legacy.js'], env);
  git(root, ['commit', '--no-verify', '-m', 'legacy'], env);
  writeFile(root, 'src/other.js', 'export const b = 2;\n');
  git(root, ['add', 'src/other.js'], env);

  const { run } = runScan(root, env, 'shape');

  assert.equal(run.status, 0, `expected no finding\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[privacy\] shape clean scanned=\d+ findings=0/);
  assert.equal(run.stdout.includes('comment-iso-date'), false, 'no rule fired');
});

test('in a MODIFIED file only the added lines are judged', (t) => {
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  const date = iso('2025', '06', '15');
  // The dated comment is committed; the staged change is a later, clean line. Masking to the added
  // lines must hide the committed comment, so this commit is clean...
  writeFile(root, 'src/legacy.js', `// released ${date}\nexport const a = 1;\n`);
  git(root, ['add', 'src/legacy.js'], env);
  git(root, ['commit', '--no-verify', '-m', 'legacy'], env);
  appendFile(root, 'src/legacy.js', 'export const b = 2;\n');
  git(root, ['add', 'src/legacy.js'], env);

  const clean = runScan(root, env, 'shape');
  assert.equal(clean.run.status, 0, `expected no finding\n${clean.run.stdout}${clean.run.stderr}`);
  assert.match(clean.run.stdout, /\[privacy\] shape clean/);

  // ...and a staged line that carries the dated comment in the same file IS the leak.
  appendFile(root, 'src/legacy.js', `// released ${date}\n`);
  git(root, ['add', 'src/legacy.js'], env);

  const leak = runScan(root, env, 'shape');
  assert.equal(leak.run.status, 1, `expected a leak\n${leak.run.stdout}${leak.run.stderr}`);
  assert.match(leak.run.stdout, /^src\/legacy\.js:4 shape shape:comment-iso-date$/m,
    'the leak is the added line, not the committed one');
});

test('a rank hit is advisory: it travels in the JSON `rank` list and never moves the verdict', (t) => {
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  const id = L('rul_', 'a1b2c3d4e5f6');
  writeFile(root, 'src/carrier.js', `export const ref = '${id}';\n`);
  git(root, ['add', 'src/carrier.js'], env);

  const { run, report } = runScan(root, env, 'shape');

  assert.equal(run.status, 0, `a rank hit is never a failure\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[privacy\] shape clean scanned=\d+ findings=0/);
  assert.match(run.stdout, /\[privacy\] verdict generic-only$/m);
  assert.notEqual(report.verdict, 'leak', 'a rank hit never makes the run a leak');
  assert.equal(run.stdout.includes('coordination-id'), false, 'a rank hit is not printed as a finding');
  assert.ok(Array.isArray(report.rank) && report.rank.length === 1, 'the report carries the rank list');
  assert.equal(report.rank[0].rule, 'shape:coordination-id');
  assert.equal(report.rank[0].tier, 'rank');
  assert.equal(report.rank[0].line, 1);
  assert.equal(JSON.stringify(report.rank).includes(id), false, 'a rank hit carries no value');
});

test('the synthetic markers on a line suppress its block hit', (t) => {
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  const date = iso('2025', '06', '15');
  writeFile(root, 'src/fixture.js', `// released ${date} synthetic sample for example.com\n`);
  git(root, ['add', 'src/fixture.js'], env);

  const { run } = runScan(root, env, 'shape');

  assert.equal(run.status, 0, `expected no finding\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[privacy\] shape clean/);
});

test('PRIVACY_SHAPE=0 disables the check, and it is on by default', (t) => {
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  const date = iso('2025', '06', '15');
  writeFile(root, 'src/new.js', `// released ${date}\n`);
  git(root, ['add', 'src/new.js'], env);

  // Without the switch the check is part of the run (and reports the staged date)...
  const on = runScan(root, env, null);
  assert.equal(hasCheck(on.report, 'shape'), true, 'the check is on by default');
  assert.equal(on.run.status, 1, `expected the default run to report the date\n${on.run.stdout}${on.run.stderr}`);

  // ...and PRIVACY_SHAPE=0 takes it out of the run entirely: no `shape` entry, the other checks run.
  const off = runScan(root, env, null, { PRIVACY_SHAPE: '0' });
  assert.equal(hasCheck(off.report, 'shape'), false, 'PRIVACY_SHAPE=0 removes shape from the run');
  assert.equal(hasCheck(off.report, 'hashed-terms'), true, 'the other checks still ran');
  assert.equal(off.report.checks.shape, undefined, 'no shape entry at all');

  // A run that NAMES the check while the switch is off is unmeasured (exit 2), never a silent pass.
  const named = runScan(root, env, 'shape', { PRIVACY_SHAPE: '0' });
  assert.equal(hasCheck(named.report, 'shape'), true, 'a named check stays in the report');
  assert.equal(named.run.status, 2, `expected unmeasured\n${named.run.stdout}${named.run.stderr}`);
});
