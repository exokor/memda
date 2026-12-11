'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');

const { parseObjectiveContract } = require('../coding/goal/objective-contract');
const {
  createGoalState,
  createAttemptResult,
  createVerificationResult,
  GoalStatus,
  GoalPhase,
  AttemptStopKind,
  VerificationStatus,
  GoalVerdictAction,
} = require('../coding/goal/goal-state');
const { evaluateGoalCompletion } = require('../coding/goal/completion-evaluator');

let revisionApi = {};
let evidenceApi = {};
try {
  revisionApi = require('../coding/goal/workspace-revision');
  evidenceApi = require('../coding/goal/evidence-ledger');
} catch (error) {
  if (error?.code !== 'MODULE_NOT_FOUND') throw error;
}

function git(cwd, args) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture(t) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-revision-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  git(cwd, ['init']);
  git(cwd, ['config', 'user.email', 'test@example.com']);
  git(cwd, ['config', 'user.name', 'Memda test']);
  fs.writeFileSync(path.join(cwd, 'app.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'ignored.bin\n');
  git(cwd, ['add', 'app.js', '.gitignore']);
  git(cwd, ['commit', '-m', 'base']);
  return cwd;
}

test('workspace revision module exposes capture and explicit sequencing APIs', () => {
  assert.equal(typeof revisionApi.captureWorkspaceRevision, 'function');
  assert.equal(typeof revisionApi.inspectWorkspaceRevisionSupport, 'function');
  assert.equal(typeof revisionApi.assignRevisionSequence, 'function');
  assert.equal(typeof revisionApi.WorkspaceRevisionError, 'function');
  assert.equal(typeof revisionApi.WorkspaceNotGitError, 'function');
  assert.equal(revisionApi.CAPTURE_DEADLINE_MS, 30_000);
  assert.equal(revisionApi.UNTRACKED_CAPTURE_LIMITS, undefined);
});

test('non-git directories are reported as unsupported without fabricating a revision', async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-non-git-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const support = await revisionApi.inspectWorkspaceRevisionSupport({ cwd });

  assert.deepEqual(support, {
    supported: false,
    authority: 'git',
    reason: 'not_git_worktree',
    detail: '',
    code: 'WORKSPACE_NOT_GIT',
  });
  await assert.rejects(
    revisionApi.captureWorkspaceRevision({ cwd }),
    (error) => error instanceof revisionApi.WorkspaceNotGitError
      && error.code === 'WORKSPACE_NOT_GIT' && error.reason === 'not_git_worktree',
  );
});

function gitReal(cwd, args) {
  return execFileSync('git', args, { env: sanitizedGitEnv(), cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

const REVISION_TMP_PREFIX = 'memda-revision-';

// Run real filesystem calls and track this test's directories. Other processes can
// create or remove their own directories while a capture is running.
function observeOwnRevisionTmpDirs(t) {
  const realMkdtemp = fsp.mkdtemp;
  const created = [];
  t.mock.method(fsp, 'mkdtemp', async function (prefix, ...rest) {
    const dir = await realMkdtemp.call(this, prefix, ...rest);
    if (typeof dir === 'string' && prefix === path.join(os.tmpdir(), REVISION_TMP_PREFIX)) {
      created.push(dir);
    }
    return dir;
  });
  return {
    created,
    assertAllOwnRemoved() {
      assert.ok(created.length > 0, `no ${REVISION_TMP_PREFIX}* temp directory was observed for this invocation`);
      const remaining = created.filter((dir) => fs.existsSync(dir));
      assert.deepEqual(remaining, [], `owned temp directories left on disk: ${remaining.join(', ')}`);
    },
  };
}

test('capture content-addresses nested repos, symlinks, ignored and non-regular files via a temp index without mutating git state', async (t) => {
  const cwd = fixture(t);
  fs.mkdirSync(path.join(cwd, 'nested'));
  git(path.join(cwd, 'nested'), ['init']);
  git(path.join(cwd, 'nested'), ['config', 'user.email', 'test@example.com']);
  git(path.join(cwd, 'nested'), ['config', 'user.name', 'Memda test']);
  fs.writeFileSync(path.join(cwd, 'nested', 'inner.txt'), 'inner\n');
  git(path.join(cwd, 'nested'), ['add', 'inner.txt']);
  git(path.join(cwd, 'nested'), ['commit', '-m', 'inner']);
  fs.symlinkSync('app.js', path.join(cwd, 'link'));
  execFileSync('mkfifo', [path.join(cwd, 'pipe')]);
  fs.writeFileSync(path.join(cwd, 'ignored.bin'), 'secret');
  fs.writeFileSync(path.join(cwd, 'untracked.txt'), 'hello\n');
  const statusBefore = gitReal(cwd, ['status', '--porcelain', '-z']);
  const stashBefore = git(cwd, ['stash', 'list']);

  const rev = await revisionApi.captureWorkspaceRevision({ cwd });

  assert.equal(rev.baseCommit, git(cwd, ['rev-parse', 'HEAD']));
  assert.match(rev.treeOid, /^[0-9a-f]{40}$/);
  const tree = git(cwd, ['ls-tree', '-r', rev.treeOid]).split('\n');
  const modeOf = (name) => tree.find((line) => line.endsWith(`\t${name}`))?.split(' ')[0];
  assert.equal(modeOf('nested'), '160000');
  assert.equal(modeOf('link'), '120000');
  assert.equal(modeOf('untracked.txt'), '100644');
  assert.equal(modeOf('pipe'), undefined);
  assert.equal(modeOf('ignored.bin'), undefined);
  assert.equal(gitReal(cwd, ['status', '--porcelain', '-z']).equals(statusBefore), true);
  assert.equal(git(cwd, ['stash', 'list']), stashBefore);
  assert.equal(stashBefore, '');
  assert.equal(Object.isFrozen(rev), true);
});

test('an unborn HEAD yields an empty baseCommit and a real tree', async (t) => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-unborn-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  git(cwd, ['init']);
  fs.writeFileSync(path.join(cwd, 'only.txt'), 'only\n');
  const rev = await revisionApi.captureWorkspaceRevision({ cwd });
  assert.equal(rev.baseCommit, '');
  assert.match(rev.treeOid, /^[0-9a-f]{40}$/);
  assert.match(git(cwd, ['ls-tree', '-r', rev.treeOid]), /only\.txt$/);
});

test('an unindexable file marks the snapshot partial; restoring it makes it complete', async (t) => {
  const cwd = fixture(t);
  fs.mkdirSync(path.join(cwd, 'sec'));
  const secret = path.join(cwd, 'sec', 'x');
  fs.writeFileSync(secret, 'x\n');
  fs.chmodSync(secret, 0o000);
  t.after(() => { try { fs.chmodSync(secret, 0o644); } catch { /* expected: fixture cleanup */ } });
  let readable = true;
  try { fs.accessSync(secret, fs.constants.R_OK); } catch { /* expected: unreadable is the point */ readable = false; }
  if (readable) return t.skip('file stays readable (root)');
  const partial = await revisionApi.captureWorkspaceRevision({ cwd });
  assert.equal(partial.partial, true);
  assert.match(partial.treeOid, /^[0-9a-f]{40}$/);
  fs.chmodSync(secret, 0o644);
  const full = await revisionApi.captureWorkspaceRevision({ cwd });
  assert.equal(full.partial, false);
  assert.notEqual(full.snapshotDigest, partial.snapshotDigest);
});

test('failures carry a reason; a broken or hung git is reported, never thrown raw', async (t) => {
  const cwd = fixture(t);
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-stub-'));
  t.after(() => fs.rmSync(stubDir, { recursive: true, force: true }));
  const broken = path.join(stubDir, 'git-broken');
  fs.writeFileSync(broken, '#!/bin/sh\necho "fatal: broken" >&2\nexit 128\n', { mode: 0o755 });
  const slow = path.join(stubDir, 'git-slow');
  fs.writeFileSync(slow, '#!/bin/sh\nexec sleep 2\n', { mode: 0o755 });

  await assert.rejects(
    revisionApi.captureWorkspaceRevision({ cwd, gitBinary: broken }),
    (error) => error instanceof revisionApi.WorkspaceRevisionError
      && !(error instanceof revisionApi.WorkspaceNotGitError) && error.reason === 'git_failed',
  );
  await assert.rejects(
    revisionApi.captureWorkspaceRevision({ cwd, gitBinary: slow, deadlineMs: 200 }),
    (error) => error instanceof revisionApi.WorkspaceRevisionError && error.reason === 'timeout',
  );
  await assert.rejects(
    revisionApi.captureWorkspaceRevision({ cwd: path.join(cwd, 'missing-dir') }),
    (error) => error.reason === 'cwd_unresolvable',
  );
});

test('inspectWorkspaceRevisionSupport never rejects and leaves no temp dirs', async (t) => {
  const cwd = fixture(t);
  const nonGit = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-non-git-')));
  t.after(() => fs.rmSync(nonGit, { recursive: true, force: true }));
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-goal-stub-'));
  t.after(() => fs.rmSync(stubDir, { recursive: true, force: true }));
  const broken = path.join(stubDir, 'git-broken');
  fs.writeFileSync(broken, '#!/bin/sh\necho "fatal: broken" >&2\nexit 128\n', { mode: 0o755 });
  const observer = observeOwnRevisionTmpDirs(t);

  const ok = await revisionApi.inspectWorkspaceRevisionSupport({ cwd });
  assert.equal(ok.supported, true);
  assert.equal(ok.authority, 'git');
  assert.equal(ok.reason, '');
  assert.match(ok.snapshot.treeOid, /^[0-9a-f]{40}$/);
  assert.equal(Object.isFrozen(ok), true);

  const notGit = await revisionApi.inspectWorkspaceRevisionSupport({ cwd: nonGit });
  assert.deepEqual(notGit, {
    supported: false, authority: 'git', reason: 'not_git_worktree', detail: '', code: 'WORKSPACE_NOT_GIT',
  });

  const failed = await revisionApi.inspectWorkspaceRevisionSupport({ cwd, gitBinary: broken });
  assert.equal(failed.supported, false);
  assert.equal(failed.reason, 'capture_failed');
  assert.equal(failed.code, 'WORKSPACE_REVISION_ERROR');
  assert.match(failed.detail, /git/);

  for (const badCwd of [undefined, 42]) {
    const bad = await revisionApi.inspectWorkspaceRevisionSupport({ cwd: badCwd });
    assert.equal(bad.supported, false);
    assert.equal(bad.reason, 'capture_failed');
  }
  observer.assertAllOwnRemoved();
});

test('repeated and concurrent captures leave the real index, stash, and temp dir untouched', async (t) => {
  const cwd = fixture(t);
  fs.writeFileSync(path.join(cwd, 'scratch.txt'), 'scratch\n');
  const indexBefore = fs.readFileSync(path.join(cwd, '.git', 'index'));
  const observer = observeOwnRevisionTmpDirs(t);
  for (let i = 0; i < 20; i += 1) await revisionApi.captureWorkspaceRevision({ cwd });
  assert.equal(fs.readFileSync(path.join(cwd, '.git', 'index')).equals(indexBefore), true);
  assert.equal(git(cwd, ['stash', 'list']), '');

  const results = await Promise.all(Array.from({ length: 10 }, () => revisionApi.captureWorkspaceRevision({ cwd })));
  assert.equal(new Set(results.map((r) => r.treeOid)).size, 1);
  assert.equal(observer.created.length, 30, 'every sequential and concurrent capture is observed');
  observer.assertAllOwnRemoved();
});

test('control: the temp-dir observer ignores unrelated memda-revision directories and catches a real leftover of its own', async (t) => {
  const observer = observeOwnRevisionTmpDirs(t);
  const unrelatedKept = fs.mkdtempSync(path.join(os.tmpdir(), REVISION_TMP_PREFIX));
  t.after(() => fs.rmSync(unrelatedKept, { recursive: true, force: true }));
  assert.throws(() => observer.assertAllOwnRemoved(), /no memda-revision-/);

  const owned = await fsp.mkdtemp(path.join(os.tmpdir(), REVISION_TMP_PREFIX));
  t.after(() => fs.rmSync(owned, { recursive: true, force: true }));

  assert.equal(fs.existsSync(unrelatedKept), true);
  assert.deepEqual(observer.created, [owned], 'only directories returned to this invocation are recorded');
  assert.throws(() => observer.assertAllOwnRemoved(), /left on disk/);

  fs.rmSync(owned, { recursive: true, force: true });
  observer.assertAllOwnRemoved();
  assert.equal(fs.existsSync(unrelatedKept), true, 'the unrelated directory is never touched or counted');
});

test('default capture discovers untracked files; add and content changes invalidate old verification while ignored files do not', async (t) => {
  const cwd = fixture(t);
  const atVerification = await revisionApi.captureWorkspaceRevision({ cwd });

  fs.writeFileSync(path.join(cwd, 'result.bin'), Buffer.from([0, 255, 1, 2]));
  const afterAdd = await revisionApi.captureWorkspaceRevision({ cwd, previous: atVerification });
  assert.equal(afterAdd.sequence, atVerification.sequence + 1);
  assert.notEqual(afterAdd.revisionId, atVerification.revisionId);
  assert.equal(afterAdd.revisionId, `revision_${afterAdd.snapshotDigest.slice(0, 24)}`);

  fs.writeFileSync(path.join(cwd, 'result.bin'), Buffer.from([0, 255, 1, 3]));
  const afterContentChange = await revisionApi.captureWorkspaceRevision({ cwd, previous: afterAdd });
  assert.equal(afterContentChange.sequence, afterAdd.sequence + 1);
  assert.notEqual(afterContentChange.treeOid, afterAdd.treeOid);

  fs.writeFileSync(path.join(cwd, 'ignored.bin'), Buffer.from([9, 8, 7]));
  const afterIgnored = await revisionApi.captureWorkspaceRevision({ cwd, previous: afterContentChange });
  assert.equal(afterIgnored.sequence, afterContentChange.sequence);
  assert.equal(afterIgnored.revisionId, afterContentChange.revisionId);
  assert.equal(afterIgnored.treeOid, afterContentChange.treeOid);

  const objectiveText = 'Create result.bin. Run npm test.';
  const objective = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [{
      requirementId: 'req_artifact', text: 'Create result.bin', source: 'user',
      sourceSpan: { start: 0, end: 17 }, kind: 'deliverable', proofPolicy: 'artifact',
    }, {
      requirementId: 'req_test', text: 'Run npm test', source: 'user',
      sourceSpan: { start: 19, end: 31 }, kind: 'verification', proofPolicy: 'runtime_check',
    }],
    residualText: [],
    explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req_test' }],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const oldAttempt = createAttemptResult({
    goalId: 'goal-untracked-race', attemptNo: 1, providerRunId: 'run-untracked-race',
    stopKind: AttemptStopKind.NO_TOOL_ANSWER,
    candidateAnswer: { text: 'Done.', transcriptRef: 'transcript:untracked-race' },
    toolEvents: [], changedFiles: ['result.bin'],
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
    modelTodos: [], modelTransitionProposal: 'complete', modelBlockerText: null,
  });
  const oldEvidence = evidenceApi.normalizeAttemptEvidence({
    contract: objective,
    workspaceRevision: atVerification.sequence,
    attempt: {
      ...oldAttempt,
      toolEvents: [{
        sourceEventId: 'untracked-race:edit', type: 'tool_pair', toolCallId: 'edit',
        toolName: 'write_file', input: { file_path: 'result.bin', content: Buffer.from([0, 255]) },
        result: { toolCallId: 'edit', ok: true },
      }, {
        sourceEventId: 'untracked-race:test', type: 'tool_pair', toolCallId: 'test',
        toolName: 'run_shell', input: { command: 'npm test', cwd },
        result: { toolCallId: 'test', ok: true, exitCode: 0 },
      }],
    },
    requirementBindings: { 'untracked-race:edit': ['req_artifact'] },
  });
  const oldVerification = createVerificationResult({
    required: true, status: VerificationStatus.PASSED, reason: 'passed', planId: 'plan-untracked-race',
    workspaceRevision: atVerification.sequence,
    checks: [{
      checkId: 'check_untracked_race', requirementIds: ['req_test'], projectRoot: cwd, command: 'npm test', exitCode: 0,
      resultRef: 'result:untracked-race', status: VerificationStatus.PASSED,
      outputDigest: '0'.repeat(64), timestamp: '2026-08-11T18:00:00.000Z',
      signal: null, timedOut: false, truncated: false,
    }],
  });
  const verdict = evaluateGoalCompletion({
    goal: createGoalState({
      goalId: 'goal-untracked-race', status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING,
      contractVersion: 1, version: 3,
    }),
    contract: objective,
    durableEvidence: { goalId: 'goal-untracked-race', records: oldEvidence },
    revision: afterAdd.sequence,
    attempt: oldAttempt,
    verification: oldVerification,
    finalizationFacts: {
      acceptanceValidators: { passed: true }, ownershipGate: { passed: true },
      reviewGate: { required: false, passed: false }, pendingApprovalIds: [], pendingUserInputIds: [],
    },
    blockers: [],
  });
  assert.equal(verdict.action, GoalVerdictAction.CONTINUE);
  assert.equal(verdict.reason, 'requirements_unsatisfied');
});

test('a content change advances the caller-threaded monotonic sequence exactly once', async (t) => {
  const cwd = fixture(t);
  const initial = await revisionApi.captureWorkspaceRevision({ cwd });
  fs.writeFileSync(path.join(cwd, 'app.js'), 'module.exports = 2;\n');
  const changed = await revisionApi.captureWorkspaceRevision({ cwd, previous: initial });
  const replay = await revisionApi.captureWorkspaceRevision({ cwd, previous: changed });
  assert.equal(changed.sequence, initial.sequence + 1);
  assert.notEqual(changed.revisionId, initial.revisionId);
  assert.equal(replay.sequence, changed.sequence);
  assert.equal(replay.revisionId, changed.revisionId);

  assert.deepEqual(revisionApi.assignRevisionSequence({
    snapshotDigest: changed.snapshotDigest,
    previous: initial,
  }), { sequence: initial.sequence + 1, revisionId: changed.revisionId });
});

test('tests passed at revision N are rejected after a later relevant edit', async (t) => {
  const cwd = fixture(t);
  const objectiveText = 'Update app.js. Run npm test.';
  const objective = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [{
      requirementId: 'req_artifact',
      text: 'Update app.js',
      source: 'user',
      sourceSpan: { start: 0, end: 13 },
      kind: 'deliverable',
      proofPolicy: 'artifact',
    }, {
      requirementId: 'req_test',
      text: 'Run npm test',
      source: 'user',
      sourceSpan: { start: 15, end: 27 },
      kind: 'verification',
      proofPolicy: 'runtime_check',
    }],
    residualText: [],
    explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req_test' }],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const atN = await revisionApi.captureWorkspaceRevision({ cwd });
  const attempt = createAttemptResult({
    goalId: 'goal-race',
    attemptNo: 1,
    providerRunId: 'run-race',
    stopKind: AttemptStopKind.NO_TOOL_ANSWER,
    candidateAnswer: { text: 'Done.', transcriptRef: 'transcript:race' },
    toolEvents: [],
    changedFiles: ['app.js'],
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0 },
    modelTodos: [],
    modelTransitionProposal: 'complete',
    modelBlockerText: null,
  });
  const evidence = evidenceApi.normalizeAttemptEvidence({
    contract: objective,
    workspaceRevision: atN.sequence,
    attempt: {
      ...attempt,
      toolEvents: [{
        sourceEventId: 'race:edit',
        type: 'tool_pair',
        toolCallId: 'edit',
        toolName: 'write_file',
        input: { file_path: 'app.js', content: 'module.exports = 1;\n' },
        result: { toolCallId: 'edit', ok: true },
      }, {
        sourceEventId: 'race:test',
        type: 'tool_pair',
        toolCallId: 'test',
        toolName: 'run_shell',
        input: { command: 'npm test', cwd },
        result: { toolCallId: 'test', ok: true, exitCode: 0 },
      }],
    },
    requirementBindings: { 'race:edit': ['req_artifact'] },
  });
  const verification = createVerificationResult({
    required: true,
    status: VerificationStatus.PASSED,
    reason: 'passed',
    planId: 'plan-race',
    workspaceRevision: atN.sequence,
    checks: [{
      checkId: 'check_race',
      requirementIds: ['req_test'],
      projectRoot: cwd,
      command: 'npm test',
      exitCode: 0,
      resultRef: 'result:race',
      status: VerificationStatus.PASSED,
      outputDigest: '0'.repeat(64),
      timestamp: '2026-08-11T18:00:00.000Z',
      signal: null,
      timedOut: false,
      truncated: false,
    }],
  });

  fs.writeFileSync(path.join(cwd, 'app.js'), 'module.exports = 99;\n');
  const afterEdit = await revisionApi.captureWorkspaceRevision({ cwd, previous: atN });
  const verdict = evaluateGoalCompletion({
    goal: createGoalState({
      goalId: 'goal-race', status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING,
      contractVersion: 1, version: 4,
    }),
    contract: objective,
    durableEvidence: { goalId: 'goal-race', records: evidence },
    revision: afterEdit.sequence,
    attempt,
    verification,
    finalizationFacts: {
      acceptanceValidators: { passed: true },
      ownershipGate: { passed: true },
      reviewGate: { required: false, passed: false },
      pendingApprovalIds: [],
      pendingUserInputIds: [],
    },
    blockers: [],
  });
  assert.equal(afterEdit.sequence, atN.sequence + 1);
  assert.equal(verdict.action, GoalVerdictAction.CONTINUE);
  assert.equal(verdict.reason, 'requirements_unsatisfied');
  assert.ok(verdict.requirementVerdicts.every((item) => item.verdict === 'unsatisfied'));
});
