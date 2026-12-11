'use strict';

// @test-inputs: ../tools/pre-commit-hook.sh ../tools/commit-msg-hook.sh ../tools/git-test-env.js ../tests/helpers/fast-precommit-hook-fixture.js

// Integration tier: `git config --bool memda.leakScanRequired` turns the external guard's
// two "NOT RUN" cases (memda.externalGuard unset, or naming a missing file) into a REFUSAL of the
// commit -- in BOTH hooks, so a policy machine cannot let an ungated commit through by a silently
// unset or moved guard. Unset/false keeps today's "one line on stderr and the commit proceeds"
// behaviour exactly, which is what an exported tree (carrying no git config) sees. Exit 3 from the
// guard ("a check did not run, but no finding") stays allowed, exactly as before.
//
// The pre-commit half drives the shared pre-commit hook fixture (tests/helpers/fast-precommit-hook-fixture.js,
// the same one tests/fast-precommit.test.js and tests-integration/pre-commit-external-guard.test.js
// use): the REAL hook over a throwaway repo whose node steps are stubs, so the guard step is reached
// without running the real gate. The commit-msg half carries the REAL commit-msg hook plus stubs for
// the node steps it runs before the guard, in the style of tests-integration/commit-msg-external-guard.test.js.
//
// Every value here is synthetic and built from parts: the stub guards are WRITTEN AT TEST TIME, every
// git spawn goes through tools/git-test-env.js, and every scratch dir lives under os.tmpdir().

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const {
  BIN_DIR_NAME, makeHookFixture, sh, stage,
} = require('../tests/helpers/fast-precommit-hook-fixture');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { binDirName } = require('../packages/shared/repo-root');
const { resolveGitleaks, GITLEAKS_VERSION } = require('../tools/privacy/scan');
const CF = require('../tools/privacy/corpus-fp');
const crypto = require('node:crypto');

const enc = (...parts) => parts.join('');
const REQUIRED_TRUE = 'true';
const REQUIRED_FALSE = 'false';
const STAGED_FILE = 'staged-note.txt';

function hookPath(root) {
  return path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh');
}

/** Run the copied REAL pre-commit hook, capturing stdout and stderr separately. */
function runPreCommit(root, env, overrides = {}) {
  const result = cp.spawnSync('bash', [hookPath(root)], {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
  });
  return { status: result.status === null ? 1 : result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

/** Stage one file whose added line carries `content`. */
function stageLine(root, env, content) {
  stage(root, env, { [STAGED_FILE]: `${content}\n` });
}

function setRequired(root, env, value) {
  sh(root, ['git', 'config', 'memda.leakScanRequired', value], env);
}

function setGuard(root, env, value) {
  sh(root, ['git', 'config', 'memda.externalGuard', value], env);
}

/** A `.js` stub guard the pre-commit hook runs under node; exits with `code` (0 = clean). */
function writePreCommitGuard(dir, code = 0) {
  const file = path.join(dir, 'guard.js');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "'use strict';",
    'process.exit(' + code + ');',
    '',
  ].join('\n'));
  return file;
}

// ---------------------------------------------------------------------------------------------
// pre-commit hook
// ---------------------------------------------------------------------------------------------

test('pre-commit: required + unset guard is REFUSED (the required-flag refusal)', (t) => {
  const { root, env } = makeHookFixture(t);
  setRequired(root, env, REQUIRED_TRUE);
  stageLine(root, env, 'an honest staged change');

  const run = runPreCommit(root, env);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^\[pre-commit\] blocked: external guard required \(memda\.leakScanRequired=true\) but NOT RUN: memda\.externalGuard is not set$/m);
  assert.equal(run.stdout.includes('[pre-commit] ok'), false, 'the commit must not reach its ok line');
});

test('pre-commit: required + a missing guard file is REFUSED', (t) => {
  const { root, env } = makeHookFixture(t);
  const missing = path.join(root, 'no-such-guard.js');
  setRequired(root, env, REQUIRED_TRUE);
  setGuard(root, env, missing);
  stageLine(root, env, 'an honest staged change');

  const run = runPreCommit(root, env);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.equal(run.stderr.includes(`[pre-commit] blocked: external guard required (memda.leakScanRequired=true) but NOT RUN: ${missing} not found`), true, run.stderr);
  assert.equal(run.stdout.includes('[pre-commit] ok'), false, 'the commit must not reach its ok line');
});

test('pre-commit: NOT required + unset guard keeps today\'s behaviour (one line, the commit proceeds)', (t) => {
  const { root, env } = makeHookFixture(t);
  stageLine(root, env, 'an honest staged change');

  const run = runPreCommit(root, env);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^pre-commit: external guard NOT RUN: memda\.externalGuard is not set$/m);
  assert.match(run.stdout, /\[pre-commit\] ok/);
});

test('pre-commit: an explicit false keeps today\'s behaviour (one line, the commit proceeds)', (t) => {
  const { root, env } = makeHookFixture(t);
  setRequired(root, env, REQUIRED_FALSE);
  stageLine(root, env, 'an honest staged change');

  const run = runPreCommit(root, env);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^pre-commit: external guard NOT RUN: memda\.externalGuard is not set$/m);
  assert.match(run.stdout, /\[pre-commit\] ok/);
});

test('pre-commit: required + a guard present exiting 0 is allowed', (t) => {
  const { root, env } = makeHookFixture(t);
  setRequired(root, env, REQUIRED_TRUE);
  setGuard(root, env, writePreCommitGuard(root, 0));
  stageLine(root, env, 'an honest staged change');

  const run = runPreCommit(root, env);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[pre-commit\] ok/);
});

test('pre-commit: required + a guard present exiting 3 (a check did not run) is still allowed', (t) => {
  const { root, env } = makeHookFixture(t);
  setRequired(root, env, REQUIRED_TRUE);
  setGuard(root, env, writePreCommitGuard(root, 3));
  stageLine(root, env, 'an honest staged change');

  const run = runPreCommit(root, env);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /a check did not run/);
  assert.match(run.stdout, /\[pre-commit\] ok/);
});

// ---------------------------------------------------------------------------------------------
// commit-msg hook
// ---------------------------------------------------------------------------------------------

const COMMIT_MSG_BIN = binDirName(__dirname);
const COMMIT_MSG_HOOK = path.join(__dirname, '..', COMMIT_MSG_BIN, 'commit-msg-hook.sh');

/** A hermetic git environment: the fixture's own config only, never the host's. */
function commitMsgEnv(root) {
  return {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: root,
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com',
  };
}

function cgit(cwd, args, env) {
  return cp.execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

/** A throwaway repo carrying the REAL commit-msg hook and stubs for the node steps before the guard. */
function commitMsgRepo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'commit-msg-required-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = commitMsgEnv(root);
  cgit(root, ['init', '-q', '-b', 'main'], env);
  const binDir = path.join(root, COMMIT_MSG_BIN);
  fs.mkdirSync(path.join(binDir, 'privacy'), { recursive: true });
  fs.copyFileSync(COMMIT_MSG_HOOK, path.join(binDir, 'commit-msg-hook.sh'));
  fs.writeFileSync(path.join(binDir, 'privacy', 'cli.js'), "'use strict';\nprocess.exit(0);\n");
  fs.writeFileSync(path.join(binDir, 'doc-status-lint.js'), "'use strict';\nprocess.exit(0);\n");
  fs.writeFileSync(path.join(binDir, 'check-isolated-commit.js'), "'use strict';\nprocess.exit(0);\n");
  fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
  cgit(root, ['add', '-A'], env);
  cgit(root, ['commit', '--no-verify', '-q', '-m', 'seed'], env);
  return { root, env, hook: path.join(binDir, 'commit-msg-hook.sh'), msgFile: path.join(root, 'COMMIT_MSG') };
}

function runCommitMsg(fx, extraEnv = {}) {
  return cp.spawnSync('bash', [fx.hook, fx.msgFile], { cwd: fx.root, env: { ...fx.env, ...extraEnv }, encoding: 'utf8' });
}

/** A `.js` stub guard the commit-msg hook runs under node; exits with `code` (0 = clean). */
function writeCommitMsgGuard(dir, code = 0) {
  const file = path.join(dir, 'guard.js');
  fs.writeFileSync(file, [
    '#!/usr/bin/env node',
    "'use strict';",
    'process.exit(' + code + ');',
    '',
  ].join('\n'));
  return file;
}

test('commit-msg: required + unset guard is REFUSED (the required-flag refusal)', (t) => {
  const fx = commitMsgRepo(t);
  cgit(fx.root, ['config', 'memda.leakScanRequired', REQUIRED_TRUE], fx.env);
  fs.writeFileSync(fx.msgFile, 'an honest commit message\n');

  const run = runCommitMsg(fx);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^\[commit-msg\] blocked: external guard required \(memda\.leakScanRequired=true\) but NOT RUN: memda\.externalGuard is not set$/m);
  assert.equal(run.stdout.includes('[commit-msg] ok'), false, 'the commit must not reach its ok line');
});

test('commit-msg: required + a missing guard file is REFUSED', (t) => {
  const fx = commitMsgRepo(t);
  const missing = path.join(fx.root, 'no-such-guard.js');
  cgit(fx.root, ['config', 'memda.leakScanRequired', REQUIRED_TRUE], fx.env);
  cgit(fx.root, ['config', 'memda.externalGuard', missing], fx.env);
  fs.writeFileSync(fx.msgFile, 'an honest commit message\n');

  const run = runCommitMsg(fx);

  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.equal(run.stderr.includes(`[commit-msg] blocked: external guard required (memda.leakScanRequired=true) but NOT RUN: ${missing} not found`), true, run.stderr);
  assert.equal(run.stdout.includes('[commit-msg] ok'), false, 'the commit must not reach its ok line');
});

test('commit-msg: NOT required + unset guard keeps today\'s behaviour (one line, the commit proceeds)', (t) => {
  const fx = commitMsgRepo(t);
  fs.writeFileSync(fx.msgFile, 'an honest commit message\n');

  const run = runCommitMsg(fx);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /^commit-msg: external guard NOT RUN: memda\.externalGuard is not set$/m);
  assert.match(run.stdout, /\[commit-msg\] ok/);
});

test('commit-msg: required + a guard present exiting 0 is allowed', (t) => {
  const fx = commitMsgRepo(t);
  cgit(fx.root, ['config', 'memda.leakScanRequired', REQUIRED_TRUE], fx.env);
  cgit(fx.root, ['config', 'memda.externalGuard', writeCommitMsgGuard(fx.root, 0)], fx.env);
  fs.writeFileSync(fx.msgFile, 'an honest commit message\n');

  const run = runCommitMsg(fx);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /\[commit-msg\] ok/);
});

test('commit-msg: required + a guard present exiting 3 (a check did not run) is still allowed', (t) => {
  const fx = commitMsgRepo(t);
  cgit(fx.root, ['config', 'memda.leakScanRequired', REQUIRED_TRUE], fx.env);
  cgit(fx.root, ['config', 'memda.externalGuard', writeCommitMsgGuard(fx.root, 3)], fx.env);
  fs.writeFileSync(fx.msgFile, 'a commit message mentioning ' + enc('ZZ', 'NORUN', 'MARK') + '\n');

  const run = runCommitMsg(fx);

  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.match(run.stderr, /a check did not run/);
  assert.match(run.stdout, /\[commit-msg\] ok/);
});

// ---------------------------------------------------------------------------------------------
// corpus-fp in the pre-commit hook's default --checks list
// ---------------------------------------------------------------------------------------------

const PRE_COMMIT_HOOK = path.join(__dirname, '..', COMMIT_MSG_BIN, 'pre-commit-hook.sh');
const PRIVACY_CLI = path.join(__dirname, '..', COMMIT_MSG_BIN, 'privacy', 'cli.js');

// The hook's destination-branch command line, mirrored (tools/pre-commit-hook.sh, the --checks list).
const HOOK_CHECKS = 'names,terms,pii,secrets,gitleaks,hashed-terms,corpus-fp';

test('structural: every privacy --checks list in the pre-commit hook carries corpus-fp', () => {
  const hook = fs.readFileSync(PRE_COMMIT_HOOK, 'utf8');
  const lists = [...hook.matchAll(/--checks ([a-z,\-]+)/g)]
    .map((match) => match[1])
    .filter((list) => list.includes('names,terms'));
  // The tools-branch echo, the destination-branch echo and the invocation itself.
  assert.ok(lists.length >= 3, `expected three privacy --checks lists, found ${lists.length}`);
  for (const list of lists) {
    assert.ok(list.split(',').includes('corpus-fp'), `corpus-fp missing from --checks ${list}`);
    assert.ok(list.split(',').includes('hashed-terms'), `hashed-terms missing from --checks ${list}`);
  }
});

test('a staged commit with NO corpus is unchanged (corpus-fp is a no-op, not a refusal)', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-fp-staged-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A hermetic git env; HOME is inherited so a pinned gitleaks (not in this checks list) still could resolve.
  const env = {
    ...sanitizedGitEnv(),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com',
  };
  cgit(root, ['init', '-q', '-b', 'main'], env);
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture base\n');
  cgit(root, ['add', 'README.md'], env);
  cgit(root, ['commit', '--no-verify', '-q', '-m', 'base'], env);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'notes.txt'), 'a plain note with ordinary words\n');
  cgit(root, ['add', 'src/notes.txt'], env);

  // No corpus on this machine: XDG_CONFIG_HOME points at an empty directory.
  const emptyXdg = path.join(root, 'empty-xdg');
  fs.mkdirSync(emptyXdg, { recursive: true });
  const reportFile = path.join(root, 'report.json');

  const run = cp.spawnSync(process.execPath, [
    PRIVACY_CLI, 'scan', '--staged', '--repo', root, '--checks', HOOK_CHECKS,
    '--generic-only', '--source', 'dest', '--json', reportFile,
  ], { cwd: root, env: { ...env, XDG_CONFIG_HOME: emptyXdg }, encoding: 'utf8' });

  assert.equal(run.status, 0, `expected a clean staged scan\n${run.stdout}${run.stderr}`);
  const parsed = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  assert.ok(parsed.checks['corpus-fp'], 'the report carries a corpus-fp row');
  assert.equal(parsed.checks['corpus-fp'].error, undefined, 'an absent corpus is a no-op, never unmeasured');
  assert.equal(parsed.checks['corpus-fp'].findings.length, 0, 'no corpus means no corpus-fp finding');
});

/** Rightmost-min winnowing over a list of fingerprints, the builder's own rule (window CF.W). */
function winnow(fps) {
  const kept = new Set();
  for (let start = 0; start + CF.W <= fps.length; start += 1) {
    let best = start;
    for (let index = start + 1; index < start + CF.W; index += 1) if (fps[index] <= fps[best]) best = index;
    kept.add(fps[best]);
  }
  return kept;
}

/**
 * A synthetic private corpus (fingerprint doc + key) under `<xdg>/ctm-memda/privacy/`, built at run
 * time from an invented token run. Returns the run of tokens so the caller can stage a carrier.
 */
function writeSyntheticCorpus(xdg, dir, seed, count) {
  const keyHex = crypto.createHash('sha256').update(seed).digest('hex');
  const key = Buffer.from(keyHex, 'hex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.corpus-key'), `${keyHex}\n`);
  const words = Array.from({ length: count }, (_, index) => `stagedcorp${index}`);
  const all = CF.fingerprints(words.join(' '), key).map((shingle) => shingle.fp);
  const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8);
  const doc = { schema: 1, k: CF.K, w: CF.W, keyId, fps: [...winnow(all)].sort() };
  fs.writeFileSync(path.join(dir, '.corpus-fp.json'), JSON.stringify(doc));
  return words;
}

test('a staged file carrying the private corpus is reported by corpus-fp, with no matched text', (t) => {
  if (resolveGitleaks().version !== GITLEAKS_VERSION) {
    t.skip('the user-level cache carries no pinned gitleaks for this checks list');
    return;
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-fp-staged-hit-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...sanitizedGitEnv(),
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com',
  };
  cgit(root, ['init', '-q', '-b', 'main'], env);
  fs.writeFileSync(path.join(root, 'README.md'), 'fixture base\n');
  cgit(root, ['add', 'README.md'], env);
  cgit(root, ['commit', '--no-verify', '-q', '-m', 'base'], env);

  // The corpus lives under a scratch XDG config home, so nothing here reads the operator's own.
  const xdg = path.join(root, 'xdg');
  const words = writeSyntheticCorpus(xdg, path.join(xdg, 'ctm-memda', 'privacy'), 'corpus-fp-staged-seed', 240);
  // 64 shared tokens (57 shingles) put well over one winnowed hit, clustered, into the file, so the
  // check reaches its block tier rather than a lone rank-tier shingle.
  const carrier = words.slice(0, 64).join(' ');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'notes.txt'), `${carrier}\n`);
  cgit(root, ['add', 'src/notes.txt'], env);

  const reportFile = path.join(root, 'report.json');
  const run = cp.spawnSync(process.execPath, [
    PRIVACY_CLI, 'scan', '--staged', '--repo', root, '--checks', HOOK_CHECKS,
    '--generic-only', '--source', 'dest', '--json', reportFile,
  ], { cwd: root, env: { ...env, XDG_CONFIG_HOME: xdg }, encoding: 'utf8' });

  assert.equal(run.status, 1, `expected a corpus hit\n${run.stdout}${run.stderr}`);
  const parsed = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
  const finding = parsed.checks['corpus-fp'].findings.find((row) => row.path === 'src/notes.txt');
  assert.ok(finding, `the carrier is reported\n${JSON.stringify(parsed.checks['corpus-fp'])}`);
  assert.equal(finding.rule, 'corpus-fp:corpus-fp');
  assert.equal(typeof finding.line, 'number', 'the finding names a line');
  // Neither stream nor the report carries the matched text, only a locator and a digest.
  assert.equal(`${run.stdout}${run.stderr}`.includes('stagedcorp'), false, 'a stream printed the matched text');
  assert.equal(JSON.stringify(parsed).includes('stagedcorp'), false, 'a report field carries the matched text');
});
