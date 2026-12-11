'use strict';

// tools/checkpoint-receipt-check.js -- the pre-commit check that an ARM-B trial lane commit carries
// a CTM-written checkpoint review receipt approving the exact staged tree.
//
// Two halves, deliberately separate:
// 1. the SCRIPT itself, driven over throwaway git repos under os.tmpdir() -- every case
// is a real staged index, a real `git write-tree` and a real receipt file, never a mock;
// 2. the HOOK WIRING, driven through the shared fixture's REAL hook body, plus one refusal
// proved through `git commit` itself, so git -- not only the script -- declines the commit.
//
// Every git spawn goes through tools/git-test-env.js and
// GIT_CONFIG_GLOBAL=/dev/null, exactly like tests/helpers/fast-precommit-hook-fixture.js: no test here
// can touch the real repository. No project directory is spelled literally (lint/layout-literal-lint.js).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../tools/git-test-env');
const check = require('../tools/checkpoint-receipt-check');
const {
  BIN_DIR_NAME, REAL_BIN, sh, makeHookFixture, runHook, stage,
} = require('./helpers/fast-precommit-hook-fixture');

const SCRIPT = path.join(REAL_BIN, 'checkpoint-receipt-check.js');
const MARKER = 'ctm-program-lane.json';
const RECEIPT_DIR = 'ctm-checkpoint';

// ── fixtures ──────────────────────────────────────────────────────────────────────────────────────

/** A throwaway git repo with one seed commit; its env is sanitized of every leaked GIT_* variable. */
function mkRepo(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-checkpoint-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: root,
    XDG_STATE_HOME: path.join(root, 'state'),
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
  };
  sh(root, ['git', 'init', '-q', '-b', 'main'], env);
  sh(root, ['git', 'config', 'user.email', 'fixture@example.com'], env);
  sh(root, ['git', 'config', 'user.name', 'Fixture'], env);
  fs.writeFileSync(path.join(root, 'seed.txt'), 'seed\n');
  sh(root, ['git', 'add', '-A'], env);
  sh(root, ['git', 'commit', '-q', '-m', 'seed'], env);
  const gitDir = sh(root, ['git', 'rev-parse', '--absolute-git-dir'], env).trim();
  return { root, env, gitDir };
}

/** Run `git <args>` and return its stdout, or null when it exits non-zero. */
function gitTry(root, args, env) {
  try {
    return execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
  } catch (error) {
 /* expected: a git command that legitimately exits non-zero (a merge conflict, a failed verify) */
    return null;
  }
}

function bMarker(overrides = {}) {
  return { version: 1, programId: 'prog_1', ticketId: 'tkt_1', branch: 'main', atMs: 1, trialArm: 'B', ...overrides };
}

function writeMarker(gitDir, marker) {
  fs.writeFileSync(path.join(gitDir, MARKER), `${JSON.stringify(marker)}\n`);
}

function goodReceipt(tree, overrides = {}) {
  return {
    version: 1,
    kind: 'ctm-checkpoint-receipt',
    review_id: 'ckr_abcdef',
    trial_id: 'trl_abcdef',
    ticket_id: 'tkt_1',
    arm: 'B',
    tree,
    head: 'a'.repeat(40),
    round: 1,
    verdict: 'approve',
    confidence: 90,
    findings_count: 0,
    reviewer: { model: 'claude-opus-5-5', route: 'anthropic-oauth', worker_ctm_session_id: 'sess_1' },
    at: '2026-11-24T00:00:00Z',
    ...overrides,
  };
}

/** Write a receipt under `<gitDir>/ctm-checkpoint/<tree>.json` (the receipt layout). */
function writeReceipt(gitDir, tree, receipt) {
  const dir = path.join(gitDir, RECEIPT_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${tree}.json`), `${JSON.stringify(receipt)}\n`);
}

/** Run the check script in `root`; capture status + both streams without throwing. */
function runCheck(root, env, overrides = {}) {
  try {
    const out = execFileSync(process.execPath, [SCRIPT], {
      cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
    });
    return { status: 0, stdout: out, stderr: '' };
  } catch (error) {
    return { status: error.status === undefined ? 1 : error.status, stdout: error.stdout || '', stderr: error.stderr || '' };
  }
}

// ── the arm-B receipt decisions ───────────────────────────────────────────────────────────

test('an arm-B lane needs an approving receipt for the staged tree', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, bMarker());
  fs.writeFileSync(path.join(root, 'seed.txt'), 'changed\n');
  sh(root, ['git', 'add', '-A'], env);
  const tree = sh(root, ['git', 'write-tree'], env).trim();

 // no receipt -> refuse, naming the tree's first 12 chars and the next step.
  let result = runCheck(root, env);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /\[checkpoint\] blocked: no checkpoint review receipt for staged tree /);
  assert.ok(result.stderr.includes(tree.slice(0, 12)), `refusal names the tree: ${result.stderr}`);
  assert.match(result.stderr, /memda_checkpoint_review\(\{kind:'diff'\}\)/);

 // request_changes -> refuse, naming the round.
  writeReceipt(gitDir, tree, goodReceipt(tree, { verdict: 'request_changes', round: 2 }));
  result = runCheck(root, env);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /the reviewer requested changes \(round 2\)/);

 // approve for THIS tree -> admit, naming the reviewer.
  writeReceipt(gitDir, tree, goodReceipt(tree));
  result = runCheck(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[checkpoint\] ok: approved by claude-opus-5-5 \(confidence 90, round 1\)/);

 // a receipt stored under the staged tree's filename but carrying a DIFFERENT tree field -> refuse.
  writeReceipt(gitDir, tree, goodReceipt('b'.repeat(40)));
  result = runCheck(root, env);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /receipt invalid: tree/);

 // a receipt for another ticket -> refuse.
  writeReceipt(gitDir, tree, goodReceipt(tree, { ticket_id: 'tkt_other' }));
  result = runCheck(root, env);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /receipt invalid: ticket_id/);

 // an unreadable marker -> refuse (fail closed: the arm cannot be ruled out).
  fs.writeFileSync(path.join(gitDir, MARKER), 'not json at all {');
  result = runCheck(root, env);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /\[checkpoint\] blocked: lane marker unreadable \(/);
});

test('validateReceipt names the first malformed field', () => {
  const tree = 'a'.repeat(40);
  const expected = { tree, ticketId: 'tkt_1' };
  assert.equal(check.validateReceipt(goodReceipt(tree), expected), null, 'a complete approve receipt is valid');
  assert.equal(check.validateReceipt(goodReceipt(tree, { verdict: 'request_changes' }), expected), null, 'request_changes is a well-formed receipt');
  assert.equal(check.validateReceipt(null, expected), 'receipt');
  assert.equal(check.validateReceipt('a string', expected), 'receipt');
  assert.equal(check.validateReceipt([], expected), 'receipt');
  assert.equal(check.validateReceipt(goodReceipt(tree, { version: 2 }), expected), 'version');
  assert.equal(check.validateReceipt(goodReceipt(tree, { kind: 'other' }), expected), 'kind');
  assert.equal(check.validateReceipt(goodReceipt(tree, { tree: 'b'.repeat(40) }), expected), 'tree');
  assert.equal(check.validateReceipt(goodReceipt(tree, { ticket_id: 'tkt_other' }), expected), 'ticket_id');
  assert.equal(check.validateReceipt(goodReceipt(tree, { reviewer: {} }), expected), 'reviewer.model');
  assert.equal(check.validateReceipt(goodReceipt(tree, { reviewer: { model: '  ' } }), expected), 'reviewer.model');
  assert.equal(check.validateReceipt(goodReceipt(tree, { reviewer: { model: 'm' } }), expected), 'reviewer.worker_ctm_session_id');
  assert.equal(check.validateReceipt(goodReceipt(tree, { verdict: 'maybe' }), expected), 'verdict');
});

test('the check reads the caller\'s GIT_INDEX_FILE (an alternate index), and an empty value means unset', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, bMarker());

 // Stage one change in the repo's own index, and another in an ALTERNATE index.
  fs.writeFileSync(path.join(root, 'seed.txt'), 'own index\n');
  sh(root, ['git', 'add', '-A'], env);
  const alt = path.join(root, 'alt.index');
  fs.copyFileSync(path.join(gitDir, 'index'), alt);
  const altEnv = { ...env, GIT_INDEX_FILE: alt };
  fs.writeFileSync(path.join(root, 'alt-only.txt'), 'alternate\n');
  sh(root, ['git', 'add', 'alt-only.txt'], altEnv);
  const altTree = sh(root, ['git', 'write-tree'], altEnv).trim();
  const ownTree = sh(root, ['git', 'write-tree'], env).trim();
  assert.notEqual(altTree, ownTree, 'the two indexes stage different trees');

  writeReceipt(gitDir, altTree, goodReceipt(altTree));
 // The alternate index is honoured: its tree's receipt admits.
  const altResult = runCheck(root, env, { GIT_INDEX_FILE: alt });
  assert.equal(altResult.status, 0, altResult.stderr);
 // The repo's own index is used when none is named: the alternate tree's receipt does not apply.
  const ownResult = runCheck(root, env);
  assert.equal(ownResult.status, 1, ownResult.stdout);
  assert.match(ownResult.stderr, /no checkpoint review receipt for staged tree /);
 // An EMPTY GIT_INDEX_FILE is "unset" here (git itself reads it as an EMPTY index): still ownTree.
  const emptyResult = runCheck(root, env, { GIT_INDEX_FILE: '' });
  assert.equal(emptyResult.status, 1, emptyResult.stdout);
  assert.ok(emptyResult.stderr.includes(ownTree.slice(0, 12)), `empty index resolves the repo's own tree: ${emptyResult.stderr}`);
});

// ── the clean-merge replay ────────────────────────────────────────────────────────────────

test('a clean merge replay is admitted with no receipt', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, bMarker());
  sh(root, ['git', 'checkout', '-q', '-b', 'side'], env);
  fs.writeFileSync(path.join(root, 'side.txt'), 'side\n');
  sh(root, ['git', 'add', '-A'], env);
  sh(root, ['git', 'commit', '-q', '-m', 'side'], env);
  sh(root, ['git', 'checkout', '-q', 'main'], env);
  fs.writeFileSync(path.join(root, 'main2.txt'), 'main2\n');
  sh(root, ['git', 'add', '-A'], env);
  sh(root, ['git', 'commit', '-q', '-m', 'main2'], env);
  sh(root, ['git', 'merge', '--no-commit', '--no-ff', '-q', 'side'], env);

  const result = runCheck(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[checkpoint\] clean merge \(replay of the automatic merge\) — no review needed/);
  assert.ok(!fs.existsSync(path.join(gitDir, RECEIPT_DIR)), 'a replay needs no receipt at all');
});

test('a conflicted merge resolved by hand and staged is refused without a receipt', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, bMarker());
  sh(root, ['git', 'checkout', '-q', '-b', 'conflict'], env);
  fs.writeFileSync(path.join(root, 'seed.txt'), 'branch side\n');
  sh(root, ['git', 'commit', '-q', '-am', 'branch side'], env);
  sh(root, ['git', 'checkout', '-q', 'main'], env);
  fs.writeFileSync(path.join(root, 'seed.txt'), 'main side\n');
  sh(root, ['git', 'commit', '-q', '-am', 'main side'], env);
  assert.equal(gitTry(root, ['merge', '--no-commit', '--no-ff', 'conflict'], env), null, 'the merge must conflict');
  assert.ok(fs.existsSync(path.join(gitDir, 'MERGE_HEAD')), 'a conflicted merge leaves MERGE_HEAD behind');
  fs.writeFileSync(path.join(root, 'seed.txt'), 'resolved by hand\n');
  sh(root, ['git', 'add', '-A'], env);

  const result = runCheck(root, env);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /no checkpoint review receipt for staged tree /);
});

// ── no git write-tree for work that is not arm B ──────────────────────────────────────────

test('no marker, and an arm-A marker, admit and run no git write-tree', (t) => {
  const { root, env, gitDir } = mkRepo(t);

 // A PATH shim: every `git` invocation (by the script) is appended to a log, then execs the real git.
  const shimDir = path.join(root, 'path-shim');
  fs.mkdirSync(shimDir);
  const log = path.join(root, 'git-argv.log');
  const realGit = sh(root, ['sh', '-c', 'command -v git'], env).trim();
  assert.ok(realGit, 'the real git must be resolvable');
  const shim = path.join(shimDir, 'git');
  fs.writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(realGit)} "$@"\n`);
  fs.chmodSync(shim, 0o755);
  const shimEnv = { PATH: `${shimDir}:${env.PATH}` };

 // no marker -> admit, no write-tree.
  fs.writeFileSync(log, '');
  let result = runCheck(root, env, shimEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[checkpoint\] not a program lane/);
  assert.ok(!fs.readFileSync(log, 'utf8').includes('write-tree'), 'a non-lane tree runs no write-tree');

 // an arm-A marker -> admit, no write-tree (the review gate is arm B only).
  writeMarker(gitDir, bMarker({ trialArm: 'A' }));
  fs.writeFileSync(log, '');
  result = runCheck(root, env, shimEnv);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[checkpoint\] not a trial arm-B lane/);
  const argvLog = fs.readFileSync(log, 'utf8');
  assert.ok(!argvLog.includes('write-tree'), `an arm-A lane runs no write-tree: ${argvLog}`);
  assert.ok(argvLog.includes('rev-parse'), `the git dir is still resolved through the shim: ${argvLog}`);
});

// ── the real hook body ────────────────────────────────────────────────────────────────────

test('the real hook refuses an arm-B commit with no receipt, through git commit itself', (t) => {
  const { root, env } = makeHookFixture(t);
  const gitDir = sh(root, ['git', 'rev-parse', '--absolute-git-dir'], env).trim();
  writeMarker(gitDir, bMarker());
  stage(root, env, { 'marker.txt': 'change\n' });
  const headBefore = sh(root, ['git', 'rev-parse', 'HEAD'], env).trim();

 // (1) the hook body itself refuses, naming the checkpoint block.
  const hookRun = runHook(root, env);
  assert.notEqual(hookRun.status, 0, hookRun.out);
  assert.match(hookRun.out, /\[pre-commit\] checkpoint: trial arm B review receipt/);
  assert.match(hookRun.out, /\[pre-commit\] blocked: trial arm B commit has no approving checkpoint review/);

 // (2) git itself refuses: install the fixture's real hook as .git/hooks/pre-commit and commit.
  const hooksDir = path.join(gitDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  const installedHook = path.join(hooksDir, 'pre-commit');
  fs.writeFileSync(installedHook, `#!/bin/sh\nexec bash ${JSON.stringify(path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh'))}\n`);
  fs.chmodSync(installedHook, 0o755);
  let commitError = null;
  try {
    sh(root, ['git', 'commit', '-m', 'arm-B change without a receipt'], env);
  } catch (error) {
 /* expected: the hook declines, so git commit exits non-zero */
    commitError = error;
  }
  assert.ok(commitError, 'git commit must exit non-zero');
  assert.match(`${commitError.stdout || ''}${commitError.stderr || ''}`, /\[pre-commit\] blocked:/);
  assert.equal(sh(root, ['git', 'rev-parse', 'HEAD'], env).trim(), headBefore, 'no commit was created');
});

test('with an approve receipt for the staged tree the check passes and git commits', (t) => {
  const { root, env } = makeHookFixture(t);
  const gitDir = sh(root, ['git', 'rev-parse', '--absolute-git-dir'], env).trim();
  writeMarker(gitDir, bMarker());
  stage(root, env, { 'marker.txt': 'reviewed change\n' });
  const tree = sh(root, ['git', 'write-tree'], env).trim();
  writeReceipt(gitDir, tree, goodReceipt(tree));

 // the check alone admits.
  const result = runCheck(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[checkpoint\] ok: approved by claude-opus-5-5/);

 // and the whole hook admits (the fixture's fast runner is green).
  const hookRun = runHook(root, env);
  assert.equal(hookRun.status, 0, hookRun.out);
  assert.match(hookRun.out, /\[checkpoint\] ok: approved by claude-opus-5-5/);

 // and a real `git commit` through the installed hook succeeds.
  const hooksDir = path.join(gitDir, 'hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, 'pre-commit'), `#!/bin/sh\nexec bash ${JSON.stringify(path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh'))}\n`);
  fs.chmodSync(path.join(hooksDir, 'pre-commit'), 0o755);
  sh(root, ['git', 'commit', '-m', 'reviewed arm-B change'], env);
  assert.match(sh(root, ['git', 'log', '-1', '--pretty=%s'], env), /reviewed arm-B change/);
});

// ── the hook's missing-script guard (tools/pre-commit-hook.sh's `else` branch) ─────────────────────
//
// The guard exists so that removing tools/checkpoint-receipt-check.js from a working tree is never a way
// around the check: a tree that carries the hook but not the script still refuses an arm-B
// lane. These three cases drive the REAL hook body through the shared fixture, deleting the fixture's
// COPY of the script after the fixture is built.

const MISSING_SCRIPT_LINE = '[pre-commit] blocked: trial arm B lane but tools/checkpoint-receipt-check.js is missing from this tree';

/** Delete the fixture's own copy of the check script, as a hand-removed file would be. */
function removeFixtureScript(root) {
  fs.rmSync(path.join(root, BIN_DIR_NAME, 'checkpoint-receipt-check.js'));
}

test('missing script: an arm-B marker refuses with the exact blocked line', (t) => {
  const { root, env } = makeHookFixture(t);
  const gitDir = sh(root, ['git', 'rev-parse', '--absolute-git-dir'], env).trim();
  writeMarker(gitDir, bMarker());
  stage(root, env, { 'marker.txt': 'change\n' });
  removeFixtureScript(root);

  const result = runHook(root, env);
 // A refusal exits non-zero and prints the line on stderr, which runHook folds into `out` on failure.
  assert.notEqual(result.status, 0, result.out);
  assert.ok(result.out.includes(MISSING_SCRIPT_LINE), `expected the exact missing-script refusal, got: ${result.out}`);
});

test('missing script: an arm-A marker is NOT refused by this block', (t) => {
  const { root, env } = makeHookFixture(t);
  const gitDir = sh(root, ['git', 'rev-parse', '--absolute-git-dir'], env).trim();
  writeMarker(gitDir, bMarker({ trialArm: 'A' }));
  stage(root, env, { 'marker.txt': 'change\n' });
  removeFixtureScript(root);

  const result = runHook(root, env);
 // The decisive evidence is the exit status: the refusal is an immediate `exit 1`, so a 0 here proves
 // this block did not fire. The absence check covers the concatenated form runHook returns on failure.
  assert.equal(result.status, 0, result.out);
  assert.ok(!result.out.includes('trial arm B lane but'), `an arm-A lane must not hit the missing-script guard: ${result.out}`);
});

test('missing script: no marker is NOT refused by this block', (t) => {
  const { root, env } = makeHookFixture(t);
  stage(root, env, { 'marker.txt': 'change\n' });
  removeFixtureScript(root);

  const result = runHook(root, env);
  assert.equal(result.status, 0, result.out);
  assert.ok(!result.out.includes('trial arm B lane but'), `a non-lane tree must not hit the missing-script guard: ${result.out}`);
});

// ═══════════════════════════════════════════════════════════════════════════════════════════════════
// tools/review-level-check.js -- "the level follows the diff" at COMMIT time.
//
// Driven over throwaway git repos under os.tmpdir() (the cases are real staged indexes, real commits
// and real merges, never a mock). The script is the one the hook calls, spawned by ABSOLUTE path, so
// its own module resolution (the real tree) is exercised as shipped. The hook WIRING is a one-line
// `[ -f ... ] && grep -q reviewLevel ... && node tools/review-level-check.js` guard: the fixture's
// bin tree does not carry the script (tests/helpers/fast-precommit-hook-fixture.js copies a named
// list), so the guard is asserted by reading the hook file, and the script itself is driven directly.
// ═══════════════════════════════════════════════════════════════════════════════════════════════════

const REVIEW_SCRIPT = path.join(REAL_BIN, 'review-level-check.js');

/** Run tools/review-level-check.js in `root`; capture status + both streams without throwing. */
function runReview(root, env, overrides = {}) {
 // spawnSync, not execFileSync: this check writes its warning to STDERR on a path that still exits 0,
 // and execFileSync only surfaces stderr on a non-zero exit.
  const res = spawnSync(process.execPath, [REVIEW_SCRIPT], {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
  });
  return { status: res.status === null ? 1 : res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

/** The lane marker a level-managed design_doc lane carries (L0, docs-only allowed writes). */
function levelMarker(overrides = {}) {
  return {
    version: 1, programId: 'prog_1', ticketId: 'tkt_1', branch: 'main', atMs: 1,
    reviewPolicy: 'none', workType: 'design_doc', reviewLevel: 'L0',
    allowedWrites: ['**/docs/**/*.html', '**/docs/**/*.md', '**/docs/INDEX.html', '**/docs/INDEX.md'],
    ...overrides,
  };
}

function markerPathOf(gitDir) {
  return path.join(gitDir, MARKER);
}

/** Write `rel` under `root` (creating its directories) and stage it. */
function writeAndStage(root, rel, body, env) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  sh(root, ['git', 'add', '--', rel], env);
}

test('a staged tools/lib/ path raises an L0 lane to L1, rewrites the marker and prints one line', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
  writeAndStage(root, 'lib/foo.js', 'module.exports = 1;\n', env);

  const result = runReview(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\[review-level\] raised L0 -> L1 by 1 path\(s\): lib\/foo\.js\n$/);

  const marker = JSON.parse(fs.readFileSync(markerPathOf(gitDir), 'utf8'));
  assert.equal(marker.reviewLevel, 'L1');
  assert.equal(marker.reviewPolicy, 'final');
  assert.equal(marker.raisedFrom, 'L0');
  assert.deepEqual(marker.raisedBy, ['lib/foo.js']);
  assert.ok(!Number.isNaN(Date.parse(marker.raisedAt)), `raisedAt is an ISO instant: ${marker.raisedAt}`);
 // the raise keeps every other key (it is a patch, not a rewrite)
  assert.equal(marker.ticketId, 'tkt_1');
  assert.equal(marker.workType, 'design_doc');
});

test('a staged protected path raises straight to L3 with the final policy', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
  writeAndStage(root, 'lib/landing/gate.js', '// landing\n', env);

  const result = runReview(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /raised L0 -> L3 by 1 path\(s\): lib\/landing\/gate\.js/);

  const marker = JSON.parse(fs.readFileSync(markerPathOf(gitDir), 'utf8'));
  assert.equal(marker.reviewLevel, 'L3');
  assert.equal(marker.reviewPolicy, 'final', 'an L3 raise is reviewed by ONE Opus final review, not levelToPolicy\'s Opus-lead none');
  assert.equal(marker.raisedFrom, 'L0');
});

test('a staged tooling script raises to L2 with the final2 policy', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
 // The tooling globs are rooted at this tree's script directory (the export renames root
 // `bin/` to `tools/`), so spell the staged path with the tree's own bin directory name.
  const staged = `${BIN_DIR_NAME}/foo-lint.js`;
  writeAndStage(root, staged, '// lint\n', env);

  const result = runReview(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`raised L0 -> L2 by 1 path\\(s\\): ${staged.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const marker = JSON.parse(fs.readFileSync(markerPathOf(gitDir), 'utf8'));
  assert.equal(marker.reviewLevel, 'L2');
  assert.equal(marker.reviewPolicy, 'final2');
});

test('a docs-only staged commit does not raise — the marker is byte-identical', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
  writeAndStage(root, 'docs/lane.html', '<p>lane</p>\n', env);
  const before = fs.readFileSync(markerPathOf(gitDir), 'utf8');

  const result = runReview(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', `no line is printed when nothing raises: ${result.stdout}`);
  assert.equal(fs.readFileSync(markerPathOf(gitDir), 'utf8'), before, 'marker untouched, the level never falls');
});

test('reverting the code path leaves the level raised (the level never falls)', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
  writeAndStage(root, 'lib/foo.js', 'module.exports = 1;\n', env);

  const first = runReview(root, env);
  assert.match(first.stdout, /raised L0 -> L1/);
  sh(root, ['git', 'commit', '-q', '-m', 'add lib/foo.js'], env);

 // revert it: the deletion is staged, so the commit cannot lower the lane
  sh(root, ['git', 'rm', '-q', 'lib/foo.js'], env);
  const before = fs.readFileSync(markerPathOf(gitDir), 'utf8');
  const second = runReview(root, env);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout, '', 'a revert is not a raise and not a lowering');
  assert.equal(fs.readFileSync(markerPathOf(gitDir), 'utf8'), before);
  const marker = JSON.parse(before);
  assert.equal(marker.reviewLevel, 'L1');
  assert.equal(marker.raisedFrom, 'L0');
});

test('an L1 marker with a docs-only index is left alone (the level never falls)', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker({ reviewLevel: 'L1', reviewPolicy: 'final', raisedFrom: 'L0', raisedBy: ['lib/foo.js'] }));
  writeAndStage(root, 'docs/lane.html', '<p>lane</p>\n', env);
  const before = fs.readFileSync(markerPathOf(gitDir), 'utf8');

  const result = runReview(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(fs.readFileSync(markerPathOf(gitDir), 'utf8'), before);
});

test('merge rule: a merge that brings a branch changing tools/lib/ files into the lane does NOT raise it', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
  sh(root, ['git', 'checkout', '-q', '-b', 'lane'], env);
  writeAndStage(root, 'docs/lane.html', '<p>lane</p>\n', env);
  sh(root, ['git', 'commit', '-q', '-m', 'lane docs'], env);
 // main advances, changing a tools/lib/ file
  sh(root, ['git', 'checkout', '-q', 'main'], env);
  writeAndStage(root, 'lib/a.js', 'main\n', env);
  sh(root, ['git', 'commit', '-q', '-m', 'main lib'], env);
 // the lane merges main: clean, no conflict
  sh(root, ['git', 'checkout', '-q', 'lane'], env);
  sh(root, ['git', 'merge', '--no-ff', '-q', '-m', 'merge main into lane', 'main'], env);
  const before = fs.readFileSync(markerPathOf(gitDir), 'utf8');

  const result = runReview(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', `main's own tools/lib/ path must not be attributed to the lane: ${result.stdout}`);
  assert.equal(fs.readFileSync(markerPathOf(gitDir), 'utf8'), before);
});

test('merge rule (fix 3): a SIDE branch carrying its own conflict-resolving merge of tools/lib/ does not raise', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
 // The side branch resolves its own conflict: two commits touch lib/landing/x.js differently and a
 // MERGE COMMIT on the side branch settles it, so x.js differs from both of that merge's parents.
  sh(root, ['git', 'checkout', '-q', '-b', 'side-a'], env);
  writeAndStage(root, 'lib/landing/x.js', 'side one\n', env);
  sh(root, ['git', 'commit', '-q', '-m', 'side a'], env);
  sh(root, ['git', 'checkout', '-q', 'main'], env);
  sh(root, ['git', 'checkout', '-q', '-b', 'side-b'], env);
  writeAndStage(root, 'lib/landing/x.js', 'side two\n', env);
  sh(root, ['git', 'commit', '-q', '-m', 'side b'], env);
  sh(root, ['git', 'checkout', '-q', 'side-a'], env);
  assert.equal(gitTry(root, ['merge', '--no-ff', 'side-b'], env), null, 'the side merge must conflict');
  fs.writeFileSync(path.join(root, 'lib/landing/x.js'), 'side resolved\n');
  sh(root, ['git', 'add', '-A'], env);
  sh(root, ['git', 'commit', '-q', '--no-edit'], env);
  const sideMerge = sh(root, ['git', 'rev-parse', 'HEAD'], env).trim();
  assert.match(
    sh(root, ['git', 'show', '--cc', '--name-only', '--format=', sideMerge], env),
    /^lib\/landing\/x\.js$/m,
    'the SIDE merge is the decoy: --cc names its path, so only --first-parent keeps it out of (b)',
  );
 // The lane commits docs only, then merges the side branch (clean — its conflict is already resolved
 // there). Nothing on the lane's own first-parent line touched tools/lib.
  sh(root, ['git', 'checkout', '-q', 'main'], env);
  sh(root, ['git', 'checkout', '-q', '-b', 'lane'], env);
  writeAndStage(root, 'docs/lane.html', '<p>lane</p>\n', env);
  sh(root, ['git', 'commit', '-q', '-m', 'lane docs'], env);
  sh(root, ['git', 'merge', '--no-ff', '-q', '-m', 'merge side-a into lane', 'side-a'], env);
  const before = fs.readFileSync(markerPathOf(gitDir), 'utf8');

  const result = runReview(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', `a merged-in SIDE branch's own merge must not be walked: ${result.stdout}`);
  assert.equal(fs.readFileSync(markerPathOf(gitDir), 'utf8'), before);
});

test('merge rule: a conflict resolution that edits a tools/lib/ file DOES raise the lane (b)', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
 // two side branches, each adding the SAME protected path with different content
  sh(root, ['git', 'checkout', '-q', '-b', 'feat1'], env);
  writeAndStage(root, 'lib/landing/x.js', 'one\n', env);
  sh(root, ['git', 'commit', '-q', '-m', 'feat1'], env);
  sh(root, ['git', 'checkout', '-q', 'main'], env);
  sh(root, ['git', 'checkout', '-q', '-b', 'feat2'], env);
  writeAndStage(root, 'lib/landing/x.js', 'two\n', env);
  sh(root, ['git', 'commit', '-q', '-m', 'feat2'], env);
 // the lane: its OWN commit is docs-only, then it merges feat1 (clean) and feat2 (conflict)
  sh(root, ['git', 'checkout', '-q', 'main'], env);
  sh(root, ['git', 'checkout', '-q', '-b', 'lane'], env);
  writeAndStage(root, 'docs/lane.html', '<p>lane</p>\n', env);
  sh(root, ['git', 'commit', '-q', '-m', 'lane docs'], env);
  sh(root, ['git', 'merge', '--no-ff', '-q', '-m', 'merge feat1', 'feat1'], env);
  assert.equal(gitTry(root, ['merge', '--no-ff', 'feat2'], env), null, 'the second merge must conflict');
  fs.writeFileSync(path.join(root, 'lib/landing/x.js'), 'resolved by hand\n');
  sh(root, ['git', 'add', '-A'], env);
  sh(root, ['git', 'commit', '-q', '--no-edit'], env);
  const mergeSha = sh(root, ['git', 'rev-parse', 'HEAD'], env).trim();
 // (b) is what makes the hand-resolved hunk count: `--cc` prints a path only when it differs from
 // EVERY parent, and the lane's own non-merge commits never touched lib/landing/x.js.
  assert.match(
    sh(root, ['git', 'show', '--cc', '--name-only', '--format=', mergeSha], env),
    /^lib\/landing\/x\.js$/m,
  );

  const result = runReview(root, env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /raised L0 -> L3 by 1 path\(s\): lib\/landing\/x\.js/);
  const marker = JSON.parse(fs.readFileSync(markerPathOf(gitDir), 'utf8'));
  assert.equal(marker.reviewLevel, 'L3');
  assert.equal(marker.reviewPolicy, 'final');
});

// ── the META-TEST moved OFF this file ─────────────────────────────────────────────────────────
// The REAL create-written marker, raised by the REAL tools/review-level-check.js, then read by the REAL
// lib/lane-trial/escalation-inputs.js reader into lib/program/escalation.js#escalationTrigger.
//
// It lives in packages/ctm/tests/final-review-escalation.test.js, NOT here: a root `tests/**`
// file may not reach a CTM module. A literal `../packages/ctm/lib...` fails
// tools/layout-literal-lint.js (the export moves the project to packages/ctm/), a seam through
// the private tooling tree fails the oss-isolation ratchet (that tree is never exported, so the
// edge crosses destinations), and a computed
// `projectDirs()`-based specifier is an undeclared dynamic require (tests/dynamic-requires.json). The
// CTM-side test needs no seam at all: it requires ../../bin/review-level-check.js (oss -> oss, and the
// export rewrites the `..`-relative specifier) and drives its real `main()` in-process.

// ── the "no measurable time on non-lane commits" rule ─────────────────────────────────────────────

/** A PATH shim that logs every `git` invocation, then execs the real git. */
function gitShim(root, env) {
  const shimDir = path.join(root, 'path-shim');
  fs.mkdirSync(shimDir, { recursive: true });
  const log = path.join(root, 'git-argv.log');
  const realGit = sh(root, ['sh', '-c', 'command -v git'], env).trim();
  assert.ok(realGit, 'the real git must be resolvable');
  const shim = path.join(shimDir, 'git');
  fs.writeFileSync(shim, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(realGit)} "$@"\n`);
  fs.chmodSync(shim, 0o755);
  return { log, env: { PATH: `${shimDir}:${env.PATH}` } };
}

test('no marker, and a marker without reviewLevel, exit 0 and run NO git command', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  const shim = gitShim(root, env);

 // (1) no marker at all: not a program lane.
  fs.writeFileSync(shim.log, '');
  let result = runReview(root, env, shim.env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(fs.readFileSync(shim.log, 'utf8'), '', 'a non-lane commit spawns no git at all');

 // (2) a marker with no reviewLevel (a lane the level rule did not cover).
  writeMarker(gitDir, { version: 1, programId: 'prog_1', ticketId: 'tkt_1', branch: 'main', atMs: 1, reviewPolicy: 'final' });
  writeAndStage(root, 'lib/foo.js', 'x\n', env);
  fs.writeFileSync(shim.log, '');
  result = runReview(root, env, shim.env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(fs.readFileSync(shim.log, 'utf8'), '', 'a lane with no reviewLevel runs no git at all');
});

test('the commit is never refused — a git that cannot run exits 0 with a warning', (t) => {
  const { root, env, gitDir } = mkRepo(t);
  writeMarker(gitDir, levelMarker());
  writeAndStage(root, 'lib/foo.js', 'x\n', env);
  const before = fs.readFileSync(markerPathOf(gitDir), 'utf8');

 // A PATH with no git at all: the script's own git calls fail, and it must still exit 0.
  const emptyBin = path.join(root, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  const result = runReview(root, env, { PATH: emptyBin });
  assert.equal(result.status, 0, `the check never refuses a commit: ${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /\[review-level\] warning: could not evaluate the review level: /);
  assert.equal(fs.readFileSync(markerPathOf(gitDir), 'utf8'), before, 'an unevaluated raise writes nothing');
});

test('the hook wires the check in, guarded on a marker that carries reviewLevel', () => {
  const hook = fs.readFileSync(path.join(REAL_BIN, 'pre-commit-hook.sh'), 'utf8');
  const at = hook.indexOf('REVIEW_LEVEL_CHECK=');
  assert.ok(at > -1, 'the hook defines the review-level check');
  const guardEnd = hook.indexOf('\nfi\n', at);
  const block = hook.slice(at, guardEnd === -1 ? at + 600 : guardEnd);
  assert.match(block, /ctm-program-lane\.json/, 'the guard reads the lane marker');
  assert.match(block, /"reviewLevel"/, 'the guard requires a reviewLevel key');
  assert.match(block, /node "\$REVIEW_LEVEL_CHECK" "\$ROOT" \|\| true/, 'the check is run with the worktree and never refuses the commit');
});
