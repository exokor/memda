'use strict';

// @test-inputs: ../tools/pre-commit-hook.sh ../tools/privacy/cli.js ../tools/privacy/hashed-terms.js

// The committed hashed-term check at the SUPPORTED entry point --
// the pre-commit hook's own `cli.js scan --staged --generic-only --source dest` run. Integration tier:
// the fixture is a throwaway git repo that carries a COPY of tools/privacy (so the seeded list is the
// fixture's, never the committed one, which must stay empty until the operator seeds the terms),
// and every case spawns git and the real CLI.
//
// The regression this pins: before this change the engine had no `hashed-terms` check, so a company
// term the destination has no other way to name reached the open-source main with every gate green. The
// fixture seeds a SYNTHETIC term through the module's own `add` verb and stages the row that carries
// it -- the exact shape of the leak -- then drives the hook's command line and asserts the redacted
// refusal. No real company term, abbreviation or machine label appears in this file (the examples are
// invented and match nothing real).

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const { resolveGitleaks, GITLEAKS_VERSION } = require('../tools/privacy/scan');
const { binScript, binDirName } = require('../packages/shared/repo-root');

// This directory is `tools/` here and `tools/` in an export (tools/layout-literal-lint): the ONE
// resolver owns that name, so the fixture copies the engine to the same relative place the export
// would keep it, and every fixture path is spelled through it rather than as a literal.
const BIN_DIR_NAME = binDirName(__dirname);
const ENGINE_SRC = path.dirname(binScript('privacy/cli.js', __dirname));
const PRE_COMMIT_HOOK = binScript('pre-commit-hook.sh', __dirname);

// The synthetic values the fixture seeds. "ZebraCorp" is the invented full name (a one-token entry);
// "zc mac" is the invented abbreviation+word pair the list carries ONLY as a two-token entry.
const TERM = 'ZebraCorp';
const ABBREV_PHRASE = 'zc mac';

/** A scratch git repo holding a copy of tools/privacy. Removed after the test. */
function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'staged-'));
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

/** A git repo with one committed base file, so `--staged` reads a real index against a real HEAD. */
function initRepo(root, env) {
  fs.mkdirSync(root, { recursive: true });
  git(root, ['init', '-b', 'main'], env);
  writeFile(root, 'README.md', 'fixture base\n');
  git(root, ['add', 'README.md'], env);
  git(root, ['commit', '--no-verify', '-m', 'base'], env);
}

/** Seed the FIXTURE's list through the module's `add` verb (never the committed one). */
function seed(root, env, phrases) {
  const seedFile = path.join(root, 'seed-phrases.txt');
  fs.writeFileSync(seedFile, `${phrases.join('\n')}\n`);
  const result = cp.spawnSync(process.execPath, [
    path.join(root, BIN_DIR_NAME, 'privacy', 'hashed-terms.js'),
    'add', '--class', 'company', '--from-file', seedFile,
  ], { cwd: root, env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
}

function cliPath(root) {
  return path.join(root, BIN_DIR_NAME, 'privacy', 'cli.js');
}

/** The hook's own command line, mirrored: the destination branch of tools/pre-commit-hook.sh. */
function runHookScan(root, env, extra = []) {
  const jsonFile = path.join(root, 'report.json');
  return cp.spawnSync(process.execPath, [
    cliPath(root), 'scan', '--staged', '--repo', root,
    '--checks', 'names,terms,pii,secrets,gitleaks,hashed-terms',
    '--generic-only', '--source', 'dest', '--json', jsonFile, ...extra,
  ], { cwd: root, env, encoding: 'utf8' });
}

function pinnedBinary(t) {
  const resolved = resolveGitleaks();
  if (resolved.version !== GITLEAKS_VERSION) {
    t.skip(`the user-level cache has no gitleaks ${GITLEAKS_VERSION}: ${resolved.reason}`);
    return false;
  }
  return true;
}

test('the hook refuses a staged company term, redacted -- the exact pre-commit command line', (t) => {
  if (!pinnedBinary(t)) return;
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  seed(root, env, [TERM, ABBREV_PHRASE]);
  writeFile(root, 'src/carrier.js', `export const owner = '${TERM}-Mac';\n`);
  git(root, ['add', 'src/carrier.js'], env);

  const run = runHookScan(root, env);

  assert.equal(run.status, 1, `expected a leak\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /^\[privacy\] hashed-terms leak scanned=\d+ findings=\d+/m,
    'the one-line-per-check summary names the check');
  assert.match(run.stdout, /^src\/carrier\.js:1 hashed-terms hashed-company-term \w+$/m,
    'the finding names the path, line, check, rule and opaque term id -- never the value');
  assert.match(run.stdout, /\[privacy\] verdict leak$/m);

  // Neither stream may carry the matched value in any of its spellings.
  const printed = `${run.stdout}${run.stderr}`;
  assert.equal(printed.includes(TERM), false, 'the report printed the term');
  assert.equal(printed.toLowerCase().includes(TERM.toLowerCase()), false, 'the report printed the term');

  // The JSON carries the redacted digest, not the value.
  const report = JSON.parse(fs.readFileSync(path.join(root, 'report.json'), 'utf8'));
  const finding = report.checks['hashed-terms'].findings.find((entry) => entry.path === 'src/carrier.js');
  assert.ok(finding, 'the report names the carrier');
  assert.equal(finding.rule, 'hashed-company-term');
  assert.equal(finding.severity, 'error');
  assert.match(finding.termId, /^\w+$/);
  assert.match(finding.valueSha8, /^[0-9a-f]{8}$/);
  assert.equal(JSON.stringify(finding).includes(TERM), false, 'no report field carries the value');
});

test('an n-gram-only abbreviation: a date and `dd if=/dev/zero` do NOT fire', (t) => {
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  seed(root, env, [ABBREV_PHRASE]);
  writeFile(root, 'src/notes.md', [
    'released 2021-01-01 to everyone',
    'run: dd if=/dev/zero of=disk.img bs=1m',
    'a bare zc token and a bare mac token are not the pair',
  ].join('\n'));
  git(root, ['add', 'src/notes.md'], env);

  // hashed-terms only, so the verdict is this check's alone (no gitleaks dependency).
  const run = cp.spawnSync(process.execPath, [
    cliPath(root), 'scan', '--staged', '--repo', root, '--checks', 'hashed-terms',
    '--generic-only', '--source', 'dest',
  ], { cwd: root, env, encoding: 'utf8' });

  assert.equal(run.status, 0, `expected no finding\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[privacy\] hashed-terms clean scanned=\d+ findings=0/);
  assert.equal(run.stdout.includes('hashed-company-term'), false, 'no rule fired');
});

test('the n-gram abbreviation DOES fire on the company spelling (the control)', (t) => {
  const root = scratch(t);
  const env = gitEnv();
  initRepo(root, env);
  seed(root, env, [ABBREV_PHRASE]);
  writeFile(root, 'src/carrier.js', `// ${ABBREV_PHRASE.replace(' ', '-')} ready\n`);
  git(root, ['add', 'src/carrier.js'], env);

  const run = cp.spawnSync(process.execPath, [
    cliPath(root), 'scan', '--staged', '--repo', root, '--checks', 'hashed-terms',
    '--generic-only', '--source', 'dest',
  ], { cwd: root, env, encoding: 'utf8' });

  assert.equal(run.status, 1, `expected a leak\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /^src\/carrier\.js:1 hashed-terms hashed-company-term \w+$/m);
  assert.equal(`${run.stdout}${run.stderr}`.includes('zc'), false, 'the abbreviation is never printed');
});

test('structural: the hook asks the engine for hashed-terms on BOTH branches', () => {
  const hook = fs.readFileSync(PRE_COMMIT_HOOK, 'utf8');
  const asked = [...hook.matchAll(/--checks ([a-z,\-]+)/g)].map((match) => match[1]);
  assert.ok(asked.length >= 1, 'the hook names an explicit --checks list');
  // Every explicit list (the tools branch, the destination branch and the invocation itself) carries
  // the new check, so a later edit that drops it from one branch goes red.
  const privacyChecks = asked.filter((list) => list.includes('names,terms'));
  assert.ok(privacyChecks.length >= 3, `expected three privacy --checks lists, found ${privacyChecks.length}`);
  for (const list of privacyChecks) assert.ok(list.split(',').includes('hashed-terms'), `missing from ${list}`);
});
