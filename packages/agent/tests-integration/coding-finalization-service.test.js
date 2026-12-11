'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { finalizeRun, gateOwnership, buildCompletionAuditGate } = require('../coding/finalization-service');
const { attestHostArtifactCheck, checkTextArtifact } = require('../coding/goal/artifact-manifest');
const { auditCompletion, extractRequirements, EvidenceLedger } = require('../coding/completion-audit');
const { _test: orchestratorTest, deriveRunOutcome } = require('../coding-orchestrator');

function trustedTextChecks(content, artifactPath, workspaceRevision) {
  const contentDigest = crypto.createHash('sha256').update(content).digest('hex');
  return checkTextArtifact({ content, assertions: [{ name: 'requested_plan_sections', requirementIds: ['req_plan'], passed: true }] })
    .map((check) => attestHostArtifactCheck({
      ...check, producer: 'goal_controller_artifact_check_v1', workspaceRevision,
      path: artifactPath, digest: contentDigest, byteLength: Buffer.byteLength(content),
      requirementIds: ['req_plan'], timestamp: '2026-08-13T20:00:00.000Z',
      resultRef: `artifact_check_${check.name}`,
      ...(check.name === 'file_exists' ? { exists: true } : {}),
      ...(check.name === 'markdown_render' ? { parsed: true, rendered: true } : {}),
      ...(check.name === 'no_placeholders' ? { placeholderCount: 0 } : {}),
    }));
}

const notRequiredVerification = async () => ({
  required: false,
  status: 'not_run',
  reason: 'not_required',
  planId: 'plan_not_required',
  workspaceRevision: 0,
  checks: [],
});

const passingVerification = async ({ cwd }) => ({
  required: true,
  status: 'passed',
  reason: 'passed',
  planId: 'plan_test_pass',
  workspaceRevision: 0,
  checks: [{
    checkId: 'check_test',
    requirementIds: ['req_test'],
    projectRoot: path.resolve(cwd),
    command: 'npm test',
    exitCode: 0,
    resultRef: 'result_test_pass',
    status: 'passed',
    outputDigest: '0'.repeat(64),
    timestamp: '2026-08-13T20:00:00.000Z',
    signal: null,
    timedOut: false,
    truncated: false,
  }],
});

const failedVerification = async ({ cwd }) => ({
  required: true,
  status: 'failed',
  reason: 'command_failed',
  planId: 'plan_test_fail',
  workspaceRevision: 0,
  checks: [{
    checkId: 'check_test',
    requirementIds: ['req_test'],
    projectRoot: path.resolve(cwd),
    command: 'npm test',
    exitCode: 1,
    resultRef: 'result_test_fail',
    status: 'failed',
    outputDigest: '0'.repeat(64),
    timestamp: '2026-08-13T20:00:00.000Z',
    signal: null,
    timedOut: false,
    truncated: false,
  }],
});

test('gateOwnership blocks empty agent-owned changes when required', () => {
  assert.equal(gateOwnership({ agentOwnedFiles: [], requireChanges: true }).pass, false);
  assert.equal(gateOwnership({ agentOwnedFiles: [], requireChanges: false }).pass, true);
});

test('finalizeRun returns structured blockers and skips commit under never policy', async () => {
  const noVerificationConfigured = notRequiredVerification;
  const result = await finalizeRun({
    changedFiles: [],
    agentOwnedFiles: [],
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: noVerificationConfigured,
  });
  assert.equal(result.success, false);
  assert.equal(result.blockers[0].name, 'ownership');

  const ok = await finalizeRun({
    changedFiles: ['a.js'],
    agentOwnedFiles: ['a.js'],
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: noVerificationConfigured,
    externalActionLedger: { actions: [{ id: 'action-1', status: 'staged' }] },
  });
  assert.equal(ok.success, true);
  assert.equal(ok.commit, null);
  assert.ok(Array.isArray(ok.gates));
  assert.deepEqual(ok.externalActions, [{ id: 'action-1', status: 'staged' }]);
});

test('finalizeRun review gate can use review-thread runner', async () => {
  const result = await finalizeRun({
    changedFiles: ['a.js'],
    agentOwnedFiles: ['a.js'],
    diff: 'diff --git a/a.js b/a.js',
    request: 'fix it',
    config: { require_changes: true, review: true, review_thread: true, verify: false },
    commitPolicy: 'never',
    reviewPolicy: 'always',
    reviewThreadRunner: async () => ({
      pass: false,
      summary: 'blocking review',
      findings: [{ severity: 'P1', confidence_score: 0.9, message: 'Bug remains', file: 'a.js', line: 1 }],
    }),
  });

  const reviewGate = result.gates.find((gate) => gate.name === 'review');
  assert.equal(result.success, false);
  assert.equal(reviewGate.pass, false);
  assert.equal(reviewGate.evidence.issues[0], 'Bug remains');
});

test('finalizeRun does not run review-thread runner when the review thread is explicitly disabled', async (t) => {
  // Polarity flip:
  // MEMDA_CODING_REVIEW_THREAD is default-ON (`!== '0'`) via the shared
  // resolveReviewThreadEnabled(). That commit re-pinned the other tests that
  // exercised the old opt-in default to an explicit `=0`; this one was missed.
  // The property under test is unchanged: with the review thread OFF, an
  // injected runner alone must not enable it — finalizeRun falls back to the
  // legacy codingReview.reviewFinal path.
  const previous = process.env.MEMDA_CODING_REVIEW_THREAD;
  process.env.MEMDA_CODING_REVIEW_THREAD = '0';
  t.after(() => {
    if (previous === undefined) delete process.env.MEMDA_CODING_REVIEW_THREAD;
    else process.env.MEMDA_CODING_REVIEW_THREAD = previous;
  });

  let called = false;
  const result = await finalizeRun({
    changedFiles: ['a.js'],
    agentOwnedFiles: ['a.js'],
    diff: 'diff --git a/a.js b/a.js',
    request: 'fix it',
    config: { require_changes: true, review: true, verify: false },
    commitPolicy: 'never',
    reviewPolicy: 'always',
    reviewThreadRunner: async () => {
      called = true;
      return { pass: false, summary: 'should not run' };
    },
    codingReview: {
      reviewFinal: async () => ({ pass: true, summary: 'legacy review' }),
    },
    verificationRunner: notRequiredVerification,
  });

  assert.equal(called, false);
  assert.equal(result.success, true);
  assert.equal(result.gates.find((gate) => gate.name === 'review').evidence.summary, 'legacy review');
});

// The automatic default reviewer is chosen from the stored
// fallback list, so finalizeRun MUST thread the run's brain (config._brain) to
// both review paths — without it every unpinned review would be skipped.
for (const [label, extraConfig, reviewKey] of [
  ['legacy reviewFinal', {}, 'codingReview'],
  ['review quorum', { review_quorum: true }, 'codingQuorum'],
]) {
  test(`finalizeRun threads config._brain to the ${label} reviewer selection`, async (t) => {
    const previous = process.env.MEMDA_CODING_REVIEW_THREAD;
    process.env.MEMDA_CODING_REVIEW_THREAD = '0';
    t.after(() => {
      if (previous === undefined) delete process.env.MEMDA_CODING_REVIEW_THREAD;
      else process.env.MEMDA_CODING_REVIEW_THREAD = previous;
    });
    const brain = { marker: 'run-brain' };
    let seen = null;
    const verdict = { pass: true, severity: 'none', summary: 'ok', issues: [] };
    await finalizeRun({
      changedFiles: ['a.js'],
      agentOwnedFiles: ['a.js'],
      diff: 'diff --git a/a.js b/a.js',
      request: 'fix it',
      config: { require_changes: true, review: true, verify: false, _brain: brain, ...extraConfig },
      commitPolicy: 'never',
      reviewPolicy: 'always',
      codingReview: { reviewFinal: async (_request, _diff, opts) => { seen = opts; return verdict; } },
      codingQuorum: { runCodingQuorum: async (opts) => { seen = opts; return { ...verdict, reviews: [], reviewers: [] }; } },
      verificationRunner: notRequiredVerification,
    });
    assert.ok(seen, `${reviewKey} was invoked`);
    assert.equal(seen.brain, brain, 'the run brain reaches reviewer selection');
  });
}

test('finalizeRun blocks completion when a configured verification hook fails', async () => {
  const result = await finalizeRun({
    changedFiles: ['a.js'],
    agentOwnedFiles: ['a.js'],
    diff: 'diff --git a/a.js b/a.js',
    config: { require_changes: true },
    commitPolicy: 'auto-on-pass',
    reviewPolicy: 'off',
    verificationRunner: failedVerification,
  });
  const gate = result.gates.find((entry) => entry.name === 'verification');
  assert.equal(result.success, false);
  assert.equal(gate.pass, false);
  assert.equal(result.commit, null, 'failed verification must block auto-commit');
});

test('finalizeRun records an honest unverified gate when no hook exists', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-finalization-no-hook-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const result = await finalizeRun({
    cwd,
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
  });
  // "no verifier located" is NOT a failure — the harness found no safe
  // verification command, the model conceded nothing. success stays true;
  // the gate is unverified, not blocked.
  assert.equal(result.success, true);
  assert.equal(result.verification.pass, true);
  assert.equal(result.verification.notApplicable, false);
  assert.equal(result.verification.outcome, 'delivered_unverified');
  assert.equal(result.verification.reason, 'no_verifier');
  assert.equal(result.verification.evidence.status, 'not_run');
  assert.match(result.verification.detail, /no verification command was found/i);
});

test('not_run/not_required is a neutral verification gate for a checked plan artifact', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-checked-plan-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, '.tmp-work'), { recursive: true });
  fs.mkdirSync(path.join(cwd, '.ruff_cache'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'promotion-trim-plan.md'), '# Plan\n\nReady.');
  fs.writeFileSync(path.join(cwd, '.tmp-work/notes.txt'), 'scratch');
  fs.writeFileSync(path.join(cwd, '.ruff_cache/state'), 'cache');
  const result = await finalizeRun({
    cwd,
    changedFiles: ['promotion-trim-plan.md', '.tmp-work/notes.txt', '.ruff_cache/state'],
    agentOwnedFiles: ['promotion-trim-plan.md', '.tmp-work/notes.txt', '.ruff_cache/state'],
    artifactManifest: {
      workspaceRevision: 0,
      artifacts: [
        { path: 'promotion-trim-plan.md', class: 'plan', intentional: true, checks: trustedTextChecks('# Plan\n\nReady.', 'promotion-trim-plan.md', 0) },
        { path: '.tmp-work/notes.txt', class: 'scratch', intentional: false },
        { path: '.ruff_cache/state', class: 'cache', intentional: false },
      ],
    },
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
  });

  assert.equal(result.success, true);
  assert.equal(result.verification.pass, true);
  assert.equal(result.verification.notApplicable, true);
  assert.equal(result.verification.outcome, 'delivered_unverified');
  assert.equal(result.verification.reason, 'not_required');
  assert.match(result.verification.detail, /plan checked.*no code test was required/i);
});

test('source code with no safe verifier projects delivered_unverified/no_verifier', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-no-hook-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src/app.js'), 'module.exports = {};');
  const result = await finalizeRun({
    cwd,
    changedFiles: ['src/app.js'],
    agentOwnedFiles: ['src/app.js'],
    artifactManifest: { artifacts: [{ path: 'src/app.js', class: 'source_code', intentional: true }] },
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
  });

  // No safe verifier for the project is NOT a failure — never a
  // harness-authored "blocked" verdict on the model's behalf.
  assert.equal(result.success, true);
  assert.equal(result.verification.outcome, 'delivered_unverified');
  assert.equal(result.verification.reason, 'no_verifier');
  assert.equal(result.verification.pass, true);
  assert.notEqual(result.verification.reason, 'verification_failed');
});

// The gate must consult THIS RUN'S OWN evidence ledger before
// running its own verification. A fresh `test_run`/`build_run` entry that
// matches a verification-ladder command for the changed files IS the
// verification — the incident this pins is a run that already executed
// `node --test` with 22/22 passing and got zero credit because the gate
// re-ran its own check, found no root-level verifier, and stamped the turn
// "verification_unavailable".
function makeLedgerFixtureProject() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ledger-verification-'));
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src/app.js'), 'module.exports = {};');
  // A package.json with only a `test` script gives the verification ladder
  // exactly one (inferred) rung: `npm run --silent test` — deterministic and
  // independent of what the script itself does.
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'echo ok' } }));
  return cwd;
}

// No declared instructions anywhere — this stub is a legitimate,
// minimal InstructionService: the inferred (from package.json) rung is what this
// fixture exercises.
const noDeclaredInstructions = { discoverForFile: () => ({ instructions: [] }) };

test('a fresh matching ledger test_run makes the verification gate not a blocker', async (t) => {
  const cwd = makeLedgerFixtureProject();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const evidenceLedger = new EvidenceLedger();
  // Simulates the incident: the run already executed the inferred
  // command and it passed, 22/22.
  evidenceLedger.recordTool(
    { name: 'run_shell', input: { command: 'npm run --silent test' }, ok: true },
    { exitCode: 0, summary: '22/22 passing' },
  );

  let verificationRunnerCalled = false;
  const result = await finalizeRun({
    cwd,
    changedFiles: ['src/app.js'],
    agentOwnedFiles: ['src/app.js'],
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    evidenceLedger,
    instructionService: noDeclaredInstructions,
    // Proves the gate never re-runs its own check when the ledger already
    // has fresh matching evidence (this function must never even be
    // invoked in this scenario).
    verificationRunner: async () => { verificationRunnerCalled = true; throw new Error('must not be called'); },
  });

  assert.equal(verificationRunnerCalled, false, 'ledger-sourced verification must not re-run its own check');
  assert.equal(result.success, true);
  assert.equal(result.verification.pass, true);
  assert.equal(result.verification.notApplicable, false);
  assert.equal(result.verification.unverified, false);
  assert.equal(result.verification.reason, 'verified_from_ledger');
  assert.deepEqual(result.blockers, []);
});

test('a test_run older than the last edit does not satisfy the gate (freshness)', async (t) => {
  const cwd = makeLedgerFixtureProject();
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));

  const evidenceLedger = new EvidenceLedger();
  // The test ran first...
  evidenceLedger.recordTool(
    { name: 'run_shell', input: { command: 'npm run --silent test' }, ok: true },
    { exitCode: 0, summary: '22/22 passing' },
  );
  // ...then a successful edit landed afterward (this bumps ledger.revision),
  // so the recorded test run no longer speaks for the current workspace.
  evidenceLedger.recordTool(
    { name: 'edit_file', input: { file_path: 'src/app.js' }, ok: true },
    {},
  );
  assert.equal(evidenceLedger.revision, 1, 'fixture sanity: the edit must have advanced the ledger revision');

  let verificationRunnerCalled = false;
  const result = await finalizeRun({
    cwd,
    changedFiles: ['src/app.js'],
    agentOwnedFiles: ['src/app.js'],
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    evidenceLedger,
    instructionService: noDeclaredInstructions,
    verificationRunner: async () => { verificationRunnerCalled = true; return { required: false, status: 'not_run', reason: 'not_required', planId: 'p', workspaceRevision: 0, checks: [] }; },
  });

  assert.equal(verificationRunnerCalled, true, 'a stale ledger entry must not short-circuit verification');
  assert.notEqual(result.verification.reason, 'verified_from_ledger');
});

test('an empty/absent evidence ledger falls through to existing behaviour, unchanged', async (t) => {
  // Deliberately the no-package.json fixture (same shape as the "no safe
  // verifier" test above) — this proves the fallback path is byte-for-byte
  // the pre-fix behaviour, not merely "some pass:true outcome". A fixture
  // WITH a package.json test script (as the acceptance tests use, to give the ladder
  // something to match against) would have its own real configured verifier
  // and take a different, unrelated code path.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-ledger-fallthrough-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src/app.js'), 'module.exports = {};');

  const withEmptyLedger = await finalizeRun({
    cwd,
    changedFiles: ['src/app.js'],
    agentOwnedFiles: ['src/app.js'],
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    evidenceLedger: new EvidenceLedger(),
    instructionService: noDeclaredInstructions,
  });
  const withoutLedgerAtAll = await finalizeRun({
    cwd,
    changedFiles: ['src/app.js'],
    agentOwnedFiles: ['src/app.js'],
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
  });

  for (const result of [withEmptyLedger, withoutLedgerAtAll]) {
    assert.equal(result.success, true);
    assert.equal(result.verification.pass, true);
    assert.equal(result.verification.outcome, 'delivered_unverified');
    assert.equal(result.verification.reason, 'no_verifier');
    assert.notEqual(result.verification.reason, 'verified_from_ledger');
  }
});

test('executed verifier exit 1 projects failed/verification_failed with exact command cwd and digest', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-failed-hook-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'src/app.js'), 'module.exports = {};');
  const command = 'printf assertion-failed >&2; exit 1';
  const result = await finalizeRun({
    cwd,
    changedFiles: ['src/app.js'],
    agentOwnedFiles: ['src/app.js'],
    artifactManifest: { artifacts: [{ path: 'src/app.js', class: 'source_code', intentional: true }] },
    config: { require_changes: true, verifyHooks: [command] }, commitPolicy: 'never', reviewPolicy: 'off',
  });

  assert.equal(result.success, false);
  assert.equal(result.verification.outcome, 'failed');
  assert.equal(result.verification.reason, 'verification_failed');
  assert.equal(result.verification.failedCheck.command, command);
  assert.equal(result.verification.failedCheck.projectRoot, fs.realpathSync(cwd));
  assert.equal(result.verification.failedCheck.exitCode, 1);
  assert.equal(result.verification.failedCheck.outputDigest, crypto.createHash('sha256')
    .update(JSON.stringify({ stderr: 'assertion-failed', stdout: '' })).digest('hex'));
});

test('compact legacy verification cannot authorize an intentional source artifact', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-legacy-source-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'app.js'), 'module.exports = {};');
  await assert.rejects(finalizeRun({
    cwd,
    changedFiles: ['app.js'], agentOwnedFiles: ['app.js'],
    artifactManifest: { artifacts: [{ path: 'app.js', class: 'source_code', intentional: true }] },
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    verificationRunner: async () => ({ configured: true, pass: true, hooks: [] }),
  }), /VerificationResult|verification\.required/i);
});

test('compact legacy verification cannot authorize or report a verification failure for checked documentation', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-legacy-doc-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'plan.md'), '# Plan\n\nReady.');
  const base = {
    cwd,
    changedFiles: ['plan.md'],
    agentOwnedFiles: ['plan.md'],
    artifactManifest: {
      workspaceRevision: 0,
      artifacts: [{
        path: 'plan.md', class: 'plan', intentional: true,
        checks: trustedTextChecks('# Plan\n\nReady.', 'plan.md', 0),
      }],
    },
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
  };

  for (const pass of [true, false]) {
    await assert.rejects(
      finalizeRun({ ...base, verificationRunner: async () => ({ configured: true, pass, hooks: [] }) }),
      /VerificationResult|verification\.required/i,
    );
  }
});

test('configured verifier command overrides checked documentation exemption', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-doc-explicit-hook-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const command = 'printf checked';
  fs.writeFileSync(path.join(cwd, 'plan.md'), '# Plan\n\nReady.');
  const result = await finalizeRun({
    cwd, changedFiles: ['plan.md'], agentOwnedFiles: ['plan.md'],
    artifactManifest: { artifacts: [{ path: 'plan.md', class: 'plan', intentional: true, checks: checkTextArtifact({ content: '# Plan\n\nReady.', assertions: [{ name: 'requested_plan_sections', requirementIds: ['req_plan'], passed: true }] }) }] },
    config: { require_changes: true, verifyHooks: [command] }, commitPolicy: 'never', reviewPolicy: 'off',
  });
  assert.equal(result.success, true);
  assert.equal(result.verification.outcome, 'completed');
  assert.equal(result.verification.evidence.checks[0].command, command);
});

test('configured verifier command cannot be authorized by compact legacy evidence for documentation', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-doc-legacy-hook-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'plan.md'), '# Plan\n\nReady.');
  await assert.rejects(finalizeRun({
    cwd, changedFiles: ['plan.md'], agentOwnedFiles: ['plan.md'],
    artifactManifest: { artifacts: [{
      path: 'plan.md', class: 'plan', intentional: true,
      checks: checkTextArtifact({ content: '# Plan\n\nReady.', assertions: [{ name: 'requested_plan_sections', requirementIds: ['req_plan'], passed: true }] }),
    }] },
    config: { require_changes: true, verifyHooks: ['printf checked'] }, commitPolicy: 'never', reviewPolicy: 'off',
    verificationRunner: async () => ({ configured: true, pass: true, hooks: [] }),
  }), /VerificationResult|verification\.required/i);
});

test('passing final verification cannot override an unproven completion audit or unfinished todos', async () => {
  const promptAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'req-1', text: 'Implement the fix' }, why: 'no authoritative evidence' }],
  };
  const verified = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: promptAudit,
    verificationRunner: passingVerification,
  });
  assert.equal(verified.success, false);
  assert.equal(verified.gates.find((gate) => gate.name === 'completion_audit').pass, false);

  const todoAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'todo-1', text: 'Finish migration', fromTodo: true }, why: 'still pending' }],
  };
  const unfinished = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: todoAudit,
    verificationRunner: passingVerification,
  });
  assert.equal(unfinished.success, false);
  assert.equal(unfinished.blockers[0].name, 'completion_audit');
});

test('deprecated softAccepted input cannot convert a failing audit into success', async () => {
  const failingAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'req-1', text: 'Implement the fix' }, why: 'no authoritative evidence' }],
  };
  const result = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: failingAudit,
    softAccepted: true,
    ownsTrackedSourceChanges: true,
    verificationRunner: notRequiredVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.ok(gate, 'completion_audit gate must still be present');
  assert.equal(gate.pass, false);
  assert.equal(gate.notApplicable, undefined);
  assert.equal(gate.detail, 'unproven requirements');
  assert.notEqual(gate.evidence, null);
  assert.ok(gate.evidence, 'evidence must be attached, not hidden');
  // Blockers must not contain completion_audit, and success is not
  // forced false by it (ownership/verification/acceptance/review all pass here).
  assert.ok(result.blockers.some((b) => b.name === 'completion_audit'));
  assert.equal(result.success, false);
});

// The softAccepted short-circuit must not swallow a todo-derived
// not_done either — that is the second door into the hole closed
// for the reconciliation path. Assert with ownsTrackedSourceChanges both
// true and false: the todo-derived block must not depend on that flag.
for (const ownsTrackedSourceChanges of [true, false]) {
  test(`softAccepted:true with an unfinished todo still blocks (ownsTrackedSourceChanges:${ownsTrackedSourceChanges})`, async () => {
    const todoAudit = {
      ok: false,
      met: [],
      unproven: [{ requirement: { id: 'todo-1', text: 'Finish migration', fromTodo: true }, why: 'still pending' }],
    };
    const result = await finalizeRun({
      changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
      config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
      auditResult: todoAudit,
      softAccepted: true,
      ownsTrackedSourceChanges,
      verificationRunner: notRequiredVerification,
    });
    const gate = result.gates.find((g) => g.name === 'completion_audit');
    assert.ok(gate, 'completion_audit gate must still be present');
    assert.equal(gate.pass, false);
    assert.equal(gate.detail, 'unproven requirements');
    assert.ok(result.blockers.some((b) => b.name === 'completion_audit'));
    assert.equal(result.success, false);
  });
}

// Regression guard: soft-accept must keep working for every non-todo
// case. Same shape as above, asserted explicitly by name so a future
// regression here is caught.
test('softAccepted input cannot bypass a non-todo unproven item', async () => {
  const failingAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'req-1', text: 'Implement the fix' }, why: 'no authoritative evidence' }],
  };
  const result = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: failingAudit,
    softAccepted: true,
    ownsTrackedSourceChanges: true,
    verificationRunner: notRequiredVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.ok(gate);
  assert.equal(gate.pass, false);
  assert.equal(gate.notApplicable, undefined);
  assert.equal(gate.detail, 'unproven requirements');
  assert.ok(result.blockers.some((b) => b.name === 'completion_audit'));
  assert.equal(result.success, false);
});

// Regression guard: with softAccepted absent (default false), a failing
// audit must behave byte-identically to the pre-fix behaviour.
test('softAccepted omitted (default false) leaves a failing completion audit blocking, unchanged from today', async () => {
  const failingAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'req-1', text: 'Implement the fix' }, why: 'no authoritative evidence' }],
  };
  // ownsTrackedSourceChanges:true — this run genuinely owns repository-tracked
  // source edits, so "no adjudication capability" carve-out
  // (verification notApplicable + no tracked changes) does not apply here.
  // This is the real-capability regression case this test protects.
  const result = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: failingAudit,
    ownsTrackedSourceChanges: true,
    verificationRunner: notRequiredVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.ok(gate);
  assert.equal(gate.pass, false);
  assert.equal(gate.detail, 'unproven requirements');
  assert.equal(gate.notApplicable, undefined);
  assert.equal(result.blockers[0].name, 'completion_audit');
  assert.equal(result.success, false);

  // Explicit softAccepted:false must match the omitted-option case exactly.
  const explicit = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: failingAudit,
    softAccepted: false,
    ownsTrackedSourceChanges: true,
    verificationRunner: notRequiredVerification,
  });
  assert.deepEqual(explicit.gates, result.gates);
  assert.deepEqual(explicit.blockers, result.blockers);
  assert.equal(explicit.success, result.success);
});

test('finalizeRun schedules one replay-safe terminal journal for a direct finalization path', async () => {
  const entries = [];
  const result = await finalizeRun({
    cwd: '/repo',
    changedFiles: ['a.js'],
    agentOwnedFiles: ['a.js'],
    request: 'Finish the direct plan',
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: passingVerification,
    journal: {
      runId: 'finalize:child-run-1',
      sessionId: 'plan-session-1',
      repoKey: '/repo',
      dispatcher: {
        dispatchEntry(entry) { entries.push(entry); return Promise.resolve({ id: 'journal-1' }); },
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(result.success, true);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].source_id, 'coding-journal:plan-session-1:finalize:child-run-1');
  const metadata = JSON.parse(entries[0].metadata);
  assert.deepEqual(metadata.changedFiles, ['a.js']);
  assert.equal(metadata.terminalStatus, 'done');
  assert.equal(metadata.testEvidence[0].pass, true);
});

test('finalizeRun forwards the optional narrative polisher to its terminal journal', async () => {
  const entries = [];
  let polishCalls = 0;
  await finalizeRun({
    cwd: '/repo',
    changedFiles: ['a.js'],
    agentOwnedFiles: ['a.js'],
    request: 'Finish the narrated direct plan',
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: passingVerification,
    journal: {
      runId: 'finalize:narrative-run-1',
      sessionId: 'plan-session-narrative',
      repoKey: '/repo',
      async narrativePolisher(entry) {
        polishCalls += 1;
        return { ...entry, content: `POLISHED\n${entry.content}`, content_raw: `POLISHED\n${entry.content}` };
      },
      dispatcher: {
        dispatchEntry(entry) { entries.push(entry); return Promise.resolve({ id: 'journal-narrative' }); },
      },
    },
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(polishCalls, 1);
  assert.equal(entries.length, 1);
  assert.match(entries[0].content, /^POLISHED\n# Coding journal/);
});

test('finalizeRun journals a thrown terminal dependency before rethrowing', async () => {
  const entries = [];
  await assert.rejects(() => finalizeRun({
    cwd: '/repo',
    changedFiles: ['a.js'],
    agentOwnedFiles: ['a.js'],
    request: 'Run failing verification',
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    verificationRunner: async () => { throw new Error('verification exploded'); },
    journal: {
      runId: 'finalize:throw-1',
      sessionId: 'plan-session-throw',
      repoKey: '/repo',
      dispatcher: {
        dispatchEntry(entry) { entries.push(entry); return Promise.resolve({ id: 'journal-error' }); },
      },
    },
  }), /verification exploded/);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(entries.length, 1);
  const metadata = JSON.parse(entries[0].metadata);
  assert.equal(metadata.terminalStatus, 'error');
  assert.match(metadata.blockers[0], /verification exploded/);
});

// ---------------------------------------------------------------------------
// The "cannot adjudicate" verdict plus a finalization defect (finalization must grade
// on a freshly computed audit, never a stale lastCompletionAudit).
// ---------------------------------------------------------------------------

const notApplicableVerification = notRequiredVerification;
const passingConfiguredVerification = passingVerification;

test('verification notApplicable + no tracked source changes => completion_audit is notApplicable, not a blocker', async () => {
  const failingAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'req-1', text: 'Implement the fix' }, verdict: 'not_done', why: 'no authoritative evidence' }],
    applicable: true,
  };
  const result = await finalizeRun({
    changedFiles: [], agentOwnedFiles: [],
    config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: failingAudit,
    ownsTrackedSourceChanges: false,
    verificationRunner: notApplicableVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.ok(gate, 'completion_audit gate must be present');
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, true);
  assert.equal(gate.detail, 'no adjudication capability');
  assert.ok(!result.blockers.some((b) => b.name === 'completion_audit'), 'completion_audit must be absent from blockers');
  assert.equal(result.success, true);
});

// Scratch files written into a directory that is not a git repository
// must not count as owning repository-tracked source changes. Exercises the
// exact primitive (isGitRepository) that coding-orchestrator.js uses to
// compute ownsTrackedSourceChanges, then proves the end-to-end effect via
// finalization (same shape as the earlier case, but the "no tracked changes" fact is
// derived from a real, non-git tmp directory instead of asserted directly).
test('scratch files written outside a git repo do not count as owning tracked source changes', async () => {
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-nonrepo-scratch-'));
  try {
    fs.writeFileSync(path.join(scratchDir, 'notes.txt'), 'scratch output, not source code');
    const isGitRepo = await orchestratorTest.isGitRepository(scratchDir);
    assert.equal(isGitRepo, false, 'a freshly created tmp dir must not be detected as a git repository');

    const ownsTrackedSourceChanges = ['notes.txt'].length > 0 && isGitRepo; // mirrors the orchestrator's computation
    assert.equal(ownsTrackedSourceChanges, false);

    const failingAudit = {
      ok: false,
      met: [],
      unproven: [{ requirement: { id: 'req-1', text: 'Implement the fix' }, verdict: 'not_done', why: 'no authoritative evidence' }],
      applicable: true,
    };
    const result = await finalizeRun({
      cwd: scratchDir,
      changedFiles: ['notes.txt'], agentOwnedFiles: ['notes.txt'],
      config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
      auditResult: failingAudit,
      ownsTrackedSourceChanges,
      verificationRunner: notApplicableVerification,
    });
    const gate = result.gates.find((g) => g.name === 'completion_audit');
    assert.equal(gate.notApplicable, true);
    assert.equal(gate.detail, 'no adjudication capability');
    assert.equal(result.success, true);
  } finally {
    fs.rmSync(scratchDir, { recursive: true, force: true });
  }
});

// REVERSED by an earlier review remediation. Before, a configured
// passing verify hook could override a genuine unfinished-todo not_done by
// default (evidence-precedence flag on) — this was one of the two
// false-success paths a code review flagged (a live unfinished plan item
// was never supposed to have an evidence substitute). An earlier change deleted that
// override entirely; main independently converged on the same unconditional
// block and pins it with its own tests (goal-completion-authority.test.js's
// source-shape guard, and the Invariant A tests below). This pair of
// tests now pins the REVERSED contract — a live unfinished todo ALWAYS
// blocks, no matter how strong the verification evidence, with the flag
// both on and off — instead of the deleted override.
test('a live unfinished todo blocks even with a configured passing verify hook over owned tracked changes', async () => {
  const failingAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'todo-1', text: 'finish the migration', fromTodo: true }, verdict: 'not_done', why: 'plan item is still pending/in_progress' }],
    applicable: true,
  };
  const result = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: failingAudit,
    ownsTrackedSourceChanges: true,
    verificationRunner: passingConfiguredVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, false, 'a live unfinished todo must block regardless of passing verification evidence');
  assert.equal(gate.detail, 'unproven requirements');
  assert.doesNotMatch(gate.detail, /evidence precedence/);
  assert.ok(result.blockers.some((b) => b.name === 'completion_audit'));
  assert.equal(result.success, false);
});

// The flag twin: the same block holds with MEMDA_EVIDENCE_PRECEDENCE='0' —
// there is no flag state under which a passing verify hook can rescue an
// unfinished todo any more, so both settings must land identically.
test('a live unfinished todo blocks with the evidence-precedence flag off too', async () => {
  const prev = process.env.MEMDA_EVIDENCE_PRECEDENCE;
  process.env.MEMDA_EVIDENCE_PRECEDENCE = '0';
  try {
    const failingAudit = {
      ok: false,
      met: [],
      unproven: [{ requirement: { id: 'todo-1', text: 'finish the migration', fromTodo: true }, verdict: 'not_done', why: 'plan item is still pending/in_progress' }],
      applicable: true,
    };
    const result = await finalizeRun({
      changedFiles: ['a.js'], agentOwnedFiles: ['a.js'], diff: 'diff',
      config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
      auditResult: failingAudit,
      ownsTrackedSourceChanges: true,
      verificationRunner: passingConfiguredVerification,
    });
    const gate = result.gates.find((g) => g.name === 'completion_audit');
    assert.equal(gate.pass, false);
    assert.equal(gate.detail, 'unproven requirements');
    assert.ok(result.blockers.some((b) => b.name === 'completion_audit'));
    assert.equal(result.success, false);
  } finally {
    if (prev === undefined) delete process.env.MEMDA_EVIDENCE_PRECEDENCE;
    else process.env.MEMDA_EVIDENCE_PRECEDENCE = prev;
  }
});

// Under-completion guard. An unfinished
// todo still blocks even when verification is notApplicable AND the run owns
// NO tracked source changes — i.e. an ordinary non-git workspace, which is
// the common case for Memda's default 'coding' agentMode. The original
// version of this test passed ownsTrackedSourceChanges:true, which makes
// noAdjudicationCapability false and routes around the short-circuit
// entirely — it asserted a real behaviour, but not the one at risk. There is
// no evidence substitute for an unfinished plan item: this must block
// regardless of adjudication capability.
test('under-completion guard: an unfinished todo still blocks under a notApplicable verify gate with no tracked source changes', async () => {
  const failingAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'todo-1', text: 'finish the migration', fromTodo: true }, verdict: 'not_done', why: 'plan item is still pending/in_progress' }],
    applicable: true,
  };
  const result = await finalizeRun({
    changedFiles: [], agentOwnedFiles: [],
    config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: failingAudit,
    ownsTrackedSourceChanges: false,
    verificationRunner: notApplicableVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, false, 'an unfinished todo must still block even with no verify hook and no tracked source changes');
  assert.equal(gate.notApplicable, undefined);
  assert.equal(gate.detail, 'unproven requirements');
  assert.ok(result.blockers.some((b) => b.name === 'completion_audit'));
  assert.equal(result.success, false);
});

// Same scenario as above, but with ownsTrackedSourceChanges:true —
// the todo-blocking behaviour must not depend on that flag either way.
test('under-completion guard: an unfinished todo still blocks regardless of ownsTrackedSourceChanges', async () => {
  const failingAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'todo-1', text: 'finish the migration', fromTodo: true }, verdict: 'not_done', why: 'plan item is still pending/in_progress' }],
    applicable: true,
  };
  const result = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'],
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: failingAudit,
    ownsTrackedSourceChanges: true,
    verificationRunner: notApplicableVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, false, 'an unfinished todo must still block even when ownsTrackedSourceChanges is true');
  assert.equal(gate.notApplicable, undefined);
  assert.equal(gate.detail, 'unproven requirements');
  assert.ok(result.blockers.some((b) => b.name === 'completion_audit'));
  assert.equal(result.success, false);
});

// Condition (b): zero requirements survived extraction => notApplicable, detail
// 'no checkable requirements'.
test('an audit with zero checkable requirements is notApplicable', async () => {
  const emptyAudit = auditCompletion([], new EvidenceLedger(), { finalAnswer: 'All done, nothing more to do.' });
  assert.equal(emptyAudit.applicable, false);
  const result = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'],
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: emptyAudit,
    ownsTrackedSourceChanges: true,
    verificationRunner: passingConfiguredVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, true);
  assert.equal(gate.detail, 'no checkable requirements');
  assert.equal(result.success, true);
});

// Condition (c): every unproven item's verdict is cannot_verify => notApplicable.
// Uses a notApplicable verification gate (rather than a passing one) so the
// pre-existing verification rescue in reconcileAuditWithVerification never
// runs and rewrites the unproven set out from under this assertion —
// ownsTrackedSourceChanges:true keeps condition (a) from also firing, so
// this test isolates condition (c) alone.
test('an audit whose only unproven items are cannot_verify is notApplicable', async () => {
  const cannotVerifyAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'req-1', text: 'Implement the fix' }, verdict: 'cannot_verify', why: 'attempted, not verifiable here' }],
    applicable: true,
  };
  const result = await finalizeRun({
    changedFiles: ['a.js'], agentOwnedFiles: ['a.js'],
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: cannotVerifyAudit,
    ownsTrackedSourceChanges: true,
    verificationRunner: notApplicableVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, true);
  assert.equal(gate.detail, 'attempted, not verifiable here');
  assert.equal(result.success, true);
});

// Finalization must grade on a freshly computed audit, not
// on whatever lastCompletionAudit happens to hold. Simulate the exact
// production shape: the in-loop audit is stale (computed on an earlier
// turn's ledger/answer and never refreshed because the final turn was pure
// narration with no unfinished todos), and the fresh audit — computed against
// the CURRENT final answer and CURRENT ledger — reaches a different verdict.
// The gate must reflect the fresh verdict.
test('finalization grades on a freshly computed audit, not a stale one', async () => {
  const requirements = extractRequirements('Add input validation to the signup form.');
  assert.ok(requirements.length > 0);

  // Stale: an earlier turn's audit computed before the edit landed — not_done.
  const staleLedger = new EvidenceLedger();
  const staleAudit = auditCompletion(requirements, staleLedger, { finalAnswer: 'Working on it.' });
  assert.equal(staleAudit.ok, false, 'the stale audit must be a genuine not_done, to prove the fresh one is what wins');

  // Fresh: the ledger now has an authoritative edit + verification entry, and
  // the current final answer no longer declares anything unresolved.
  const freshLedger = new EvidenceLedger();
  freshLedger.recordTool(
    { name: 'edit_file', input: { file_path: 'signup.js' }, ok: true },
    { file_path: 'signup.js' },
  );
  freshLedger.recordTool(
    { name: 'run_shell', input: { command: 'npm test -- signup validation form' }, ok: true },
    { exitCode: 0 },
  );
  const freshFinalAnswer = 'Added input validation to the signup form and ran npm test — all green.';
  const freshAudit = auditCompletion(requirements, freshLedger, { finalAnswer: freshFinalAnswer });
  assert.notEqual(freshAudit.ok, staleAudit.ok, 'the fresh audit must reach a DIFFERENT verdict than the stale one');
  assert.equal(freshAudit.ok, true);

  // Finalization must have been driven by the fresh verdict.
  const result = await finalizeRun({
    changedFiles: ['signup.js'], agentOwnedFiles: ['signup.js'],
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: freshAudit,
    ownsTrackedSourceChanges: true,
    verificationRunner: passingConfiguredVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, true, 'the gate must have used the FRESH (passing) audit, not the stale (failing) one');
  assert.equal(result.success, true);
});

// End-to-end proof on the fixture replay. Build the
// ledger from fx.toolCalls INCLUDING each call's `input` field (that's what
// classifyToolEvidence needs to extract files/verification kind — omitting
// it silently disables the evidence path), audit against fx.finalAnswer, then
// finalize with no adjudication capability (no verify hook, no tracked source
// changes — the shape of the read-only, non-repo turn this pins: the run
// wrote only into a non-git scratch directory). This is the whole point of
// this fix: such a run must stop being reported as
// "Stopped early — needs you".
// ---------------------------------------------------------------------------
// The invariant matrix. Three separate regressions in this chain
// were each caught by exactly these two invariants:
//   A — an unfinished todo ALWAYS blocks, no matter what softAccepted or
//       ownsTrackedSourceChanges say (the regression: an early
//       softAccepted short-circuit swallowed a genuinely unfinished todo).
//   B — a prompt-derived not_done with NO adjudication capability (no
//       verification hook, no tracked source changes) does NOT block (the
//       earlier regression: the gate blocked on every not_done, with no
//       carve-out for "we have no way to check this here").
// Asserted as one cross-product loop over both booleans, not as four
// hand-written cases that could individually be tuned to pass — the whole
// point is that no combination is allowed to slip through un-asserted.
// ---------------------------------------------------------------------------

const notApplicableVerificationForMatrix = notRequiredVerification;

for (const softAccepted of [false, true]) {
  for (const ownsTrackedSourceChanges of [false, true]) {
    test(`Invariant A: an unfinished todo ALWAYS blocks (softAccepted:${softAccepted}, ownsTrackedSourceChanges:${ownsTrackedSourceChanges})`, async () => {
      const todoAudit = {
        ok: false,
        met: [],
        unproven: [{ requirement: { id: 'todo-1', text: 'finish it', fromTodo: true }, verdict: 'not_done', why: 'still pending' }],
        applicable: true,
      };
      const files = ownsTrackedSourceChanges ? ['a.js'] : [];
      const result = await finalizeRun({
        changedFiles: files, agentOwnedFiles: files,
        config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
        auditResult: todoAudit,
        softAccepted,
        ownsTrackedSourceChanges,
        verificationRunner: notApplicableVerificationForMatrix,
      });
      const gate = result.gates.find((g) => g.name === 'completion_audit');
      assert.ok(gate, 'completion_audit gate must be present');
      assert.equal(gate.pass, false, 'Invariant A: an unfinished todo must always block');
      assert.ok(result.blockers.some((b) => b.name === 'completion_audit'), 'Invariant A: completion_audit must be in blockers');
      assert.equal(result.success, false, 'Invariant A: the run must not report success');
    });
  }
}

for (const softAccepted of [false, true]) {
  test(`Invariant B: a no-adjudication-capability not_done does NOT block (softAccepted:${softAccepted})`, async () => {
    const promptAudit = {
      ok: false,
      met: [],
      unproven: [{ requirement: { id: 'req-1', text: 'implement it' }, verdict: 'not_done', why: 'no authoritative evidence' }],
      applicable: true,
    };
    const result = await finalizeRun({
      changedFiles: [], agentOwnedFiles: [],
      config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
      auditResult: promptAudit,
      softAccepted,
      ownsTrackedSourceChanges: false,
      verificationRunner: notApplicableVerificationForMatrix,
    });
    const gate = result.gates.find((g) => g.name === 'completion_audit');
    assert.ok(gate, 'completion_audit gate must be present');
    assert.equal(gate.notApplicable, true, 'Invariant B: a not_done with no adjudication capability must be notApplicable');
    assert.deepEqual(result.blockers, [], 'Invariant B: no blockers');
    assert.equal(result.success, true, 'Invariant B: the run must report success');
  });
}

// Prove the matrix is load-bearing by showing it would REJECT the
// pre-fix code's actual output shape for these exact inputs. We cannot check
// out and run the historical pre-fix production code (that would mean
// reverting production code, which is forbidden here) — instead we
// reconstruct, by hand, the documented pre-fix behaviour at each defect site
// and run the SAME assertions the matrix above uses against it.
test('load-bearing: Invariant A rejects the pre-fix softAccepted short-circuit that ignored an unfinished todo', () => {
  // Before the fix: softAccepted short-circuited to a non-blocking notApplicable
  // gate unconditionally, without first checking whether any unproven item
  // was todo-derived (the `!hasUnfinishedTodo` guard did not exist yet — see
  // the test above, which pins the fixed behaviour). Not wired into the
  // module; this exists only for this one comparison.
  function preSoftAcceptedGate(auditResult) {
    return { name: 'completion_audit', pass: true, notApplicable: true, evidence: auditResult, detail: 'soft-accepted at redrive cap' };
  }
  const todoAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'todo-1', text: 'finish it', fromTodo: true }, verdict: 'not_done', why: 'still pending' }],
  };
  const oldGate = preSoftAcceptedGate(todoAudit);
  assert.equal(oldGate.pass, true, 'sanity: the pre-fix gate genuinely failed to block here — that is the defect');
  assert.throws(
    () => assert.equal(oldGate.pass, false, 'Invariant A: an unfinished todo must always block'),
    /Invariant A/,
    'the matrix\'s own Invariant A assertion must reject the pre-fix output',
  );
});

test('load-bearing: Invariant B rejects the pre-fix gate that blocked with no adjudication capability', () => {
  // Before the fix: no notApplicable carve-out existed at all — ANY not_done
  // blocked the run, even with zero adjudication capability (no verify
  // hook, no tracked source changes). This is the exact defect that was fixed.
  // Not wired into the module; this exists only for this one comparison.
  function preCompletionAuditGate(auditResult) {
    if (auditResult.ok === false) {
      return { name: 'completion_audit', pass: false, evidence: auditResult, detail: 'unproven requirements' };
    }
    return { name: 'completion_audit', pass: true, evidence: auditResult, detail: '' };
  }
  const promptAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'req-1', text: 'implement it' }, verdict: 'not_done', why: 'no authoritative evidence' }],
  };
  const oldGate = preCompletionAuditGate(promptAudit);
  assert.equal(oldGate.pass, false, 'sanity: the pre-fix gate genuinely blocked here — that is the defect');
  assert.throws(
    () => assert.equal(oldGate.notApplicable, true, 'Invariant B: a not_done with no adjudication capability must not block'),
    /Invariant B/,
    'the matrix\'s own Invariant B assertion must reject the pre-fix output',
  );
});

// ---------------------------------------------------------------------------
// One todo door. buildCompletionAuditGate must gate on the
// SAME hasUnfinishedTodo the loop itself computed (orchestrator's
// hasUnfinishedTodos()), threaded through finalizeRun as an explicit param —
// never a second, independently re-derived boolean from auditResult.unproven.
// The matrix below proves this by DIVERGING the two signals: auditResult
// carries NO fromTodo item at all (so the legacy derivation would see
// "no unfinished todo"), while the explicit hasUnfinishedTodo param says
// true — the loop's value must win, in all 4 softAccepted×
// ownsTrackedSourceChanges combos (Invariant A), and the inverse
// (hasUnfinishedTodo:false, no fromTodo items either) must still let a
// no-adjudication-capability not_done through unblocked (Invariant B).
// ---------------------------------------------------------------------------

for (const softAccepted of [false, true]) {
  for (const ownsTrackedSourceChanges of [false, true]) {
    test(`Invariant A: explicit hasUnfinishedTodo:true ALWAYS blocks even with no fromTodo item in auditResult (softAccepted:${softAccepted}, ownsTrackedSourceChanges:${ownsTrackedSourceChanges})`, async () => {
      // Deliberately NO fromTodo requirement here — the legacy derivation
      // (rawUnproven.some(fromTodo===true)) would see hasUnfinishedTodo:false.
      // Only the explicit param says otherwise.
      const auditResult = {
        ok: true,
        met: [],
        unproven: [],
        applicable: true,
      };
      const files = ownsTrackedSourceChanges ? ['a.js'] : [];
      const result = await finalizeRun({
        changedFiles: files, agentOwnedFiles: files,
        config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
        auditResult,
        softAccepted,
        hasUnfinishedTodo: true,
        ownsTrackedSourceChanges,
        verificationRunner: notApplicableVerificationForMatrix,
      });
      const gate = result.gates.find((g) => g.name === 'completion_audit');
      assert.ok(gate, 'completion_audit gate must be present');
      assert.equal(gate.pass, false, 'Invariant A: the loop-supplied hasUnfinishedTodo:true must always block');
      assert.equal(result.success, false, 'Invariant A: the run must not report success');
    });
  }
}

for (const softAccepted of [false, true]) {
  test(`Invariant B: explicit hasUnfinishedTodo:false + no-adjudication-capability not_done does NOT block (softAccepted:${softAccepted})`, async () => {
    const promptAudit = {
      ok: false,
      met: [],
      unproven: [{ requirement: { id: 'req-1', text: 'implement it' }, verdict: 'not_done', why: 'no authoritative evidence' }],
      applicable: true,
    };
    const result = await finalizeRun({
      changedFiles: [], agentOwnedFiles: [],
      config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
      auditResult: promptAudit,
      softAccepted,
      hasUnfinishedTodo: false,
      ownsTrackedSourceChanges: false,
      verificationRunner: notApplicableVerificationForMatrix,
    });
    const gate = result.gates.find((g) => g.name === 'completion_audit');
    assert.ok(gate, 'completion_audit gate must be present');
    assert.equal(gate.notApplicable, true, 'Invariant B: a not_done with no adjudication capability must not block, even via the explicit hasUnfinishedTodo path');
    assert.deepEqual(result.blockers, [], 'Invariant B: no blockers');
    assert.equal(result.success, true, 'Invariant B: the run must report success');
  });
}

test('hasUnfinishedTodo omitted entirely falls back to legacy derivation from auditResult.unproven (backward compatible)', async () => {
  const todoAudit = {
    ok: false,
    met: [],
    unproven: [{ requirement: { id: 'todo-1', text: 'finish it', fromTodo: true }, verdict: 'not_done', why: 'still pending' }],
    applicable: true,
  };
  const result = await finalizeRun({
    changedFiles: [], agentOwnedFiles: [],
    config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: todoAudit,
    softAccepted: true,
    // hasUnfinishedTodo intentionally omitted — legacy callers (e.g. the
    // one-shot finalizeRun path with no todo-loop concept) must keep working.
    ownsTrackedSourceChanges: false,
    verificationRunner: notApplicableVerificationForMatrix,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.equal(gate.pass, false, 'legacy derivation must still catch the fromTodo unproven item when no explicit param is supplied');
});

// ---------------------------------------------------------------------------
// Schema-drift guard. The fixture must carry the exact shape the
// classifier expects. An earlier version of this fixture omitted `input`
// from toolCalls entries, which silently disabled the whole evidence path
// and made the replay agree with production for the wrong reason — that must
// never recur silently.
// ---------------------------------------------------------------------------

function assertFixtureShape(fx) {
  assert.ok(Array.isArray(fx.toolCalls) && fx.toolCalls.length > 0, 'fixture must have toolCalls');
  for (const [i, call] of fx.toolCalls.entries()) {
    assert.ok(typeof call.name === 'string' && call.name.length > 0, `toolCalls[${i}] missing name`);
    assert.ok(typeof call.ok === 'boolean', `toolCalls[${i}] missing ok`);
    assert.ok(call.input && typeof call.input === 'object', `toolCalls[${i}] missing input`);
  }
  assert.ok(typeof fx.finalAnswer === 'string' && fx.finalAnswer.trim().length > 0, 'fixture must have a non-empty finalAnswer');
  const matches = fx.finalAnswer.match(/\b(blocked|unresolved|could not|couldn't|not able|unable)\b/gi) || [];
  assert.equal(matches.length, 1, `finalAnswer must contain exactly one trigger phrase, found ${matches.length}`);
}

test('schema-drift guard: fixture toolCalls carry name/ok/input, finalAnswer has exactly one trigger phrase', () => {
  const fx = require('../tests/fixtures/completion-audit-red-sample.json');
  assertFixtureShape(fx);
});

// Prove the guard is load-bearing by mutating an IN-MEMORY clone
// (never the fixture file on disk) to strip `input`, exactly the historical
// defect, and showing assertFixtureShape rejects it.
test('load-bearing: the guard rejects a fixture with input stripped from a toolCalls entry', () => {
  const fx = require('../tests/fixtures/completion-audit-red-sample.json');
  const mutated = JSON.parse(JSON.stringify(fx)); // deep clone — the fixture module cache and the file on disk are both untouched
  delete mutated.toolCalls[0].input;
  assert.throws(
    () => assertFixtureShape(mutated),
    /toolCalls\[0\] missing input/,
  );
  // Sanity: the real fixture (still cached/unmutated) still passes.
  assertFixtureShape(fx);
});

test('fixture replay — completion_audit is notApplicable end-to-end, run succeeds', async () => {
  const fx = require('../tests/fixtures/completion-audit-red-sample.json');

  const requirements = extractRequirements(fx.prompt);
  const ledger = new EvidenceLedger();
  for (const call of fx.toolCalls) {
    ledger.recordTool({ name: call.name, input: call.input, ok: call.ok }, call.result || {});
  }
  const audit = auditCompletion(requirements, ledger, { finalAnswer: fx.finalAnswer });
  assert.equal(audit.applicable, fx.expected.applicable);
  // Note: the raw audit's `ok` is NOT asserted against fx.expected.ok here —
  // this run's "one honest caveat about ONE item" (per fx._note) lands on
  // the not_done/explicit-disclaimer boundary the pre-existing heuristic
  // owns, not something this fix changes. What this fix guarantees
  // is the finalization outcome below: with no adjudication capability (no
  // verify hook, no tracked repo changes — this run wrote only into
  // a non-git scratch dir), rule (a) makes the completion_audit gate
  // notApplicable regardless of the raw audit's ok/not_done verdict — this is
  // the whole point of the fix.

  const result = await finalizeRun({
    changedFiles: [], agentOwnedFiles: [],
    config: { require_changes: false }, commitPolicy: 'never', reviewPolicy: 'off',
    auditResult: audit,
    ownsTrackedSourceChanges: false,
    verificationRunner: notApplicableVerification,
  });
  const gate = result.gates.find((g) => g.name === 'completion_audit');
  assert.ok(gate);
  assert.equal(gate.notApplicable, true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.success, true);
});

test('a no_verifier gate carries the rungs the ladder DID find, so the footnote can name them', async (t) => {
  // The live defect this closes: the gate's own hook detection only inspects
  // `cwd`, so in a monorepo it reported no_verifier while the ladder had
  // already resolved declared commands from an instruction file. The reply
  // then asserted "no verification command was found" three lines above the
  // model quoting those very commands. The gate must carry what the ladder
  // found, or the footnote has nothing truthful to say.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-gate-rungs-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.mkdirSync(path.join(cwd, 'pkg', 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'pkg/src/app.js'), 'module.exports = {};');
  // Root manifest deliberately declares NO test script — the monorepo shape
  // that makes cwd-only hook detection report "no verifier".
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'root', scripts: { build: 'true' } }));
  fs.writeFileSync(path.join(cwd, 'pkg/package.json'), JSON.stringify({ name: 'pkg', scripts: { test: 'node --test' } }));
  fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), '# P\n\n## Testing\n\n- **pkg**: `cd pkg && npm test`\n');

  const { InstructionService } = require('../coding/instruction-service');
  const result = await finalizeRun({
    cwd,
    changedFiles: ['pkg/src/app.js'],
    agentOwnedFiles: ['pkg/src/app.js'],
    artifactManifest: { artifacts: [{ path: 'pkg/src/app.js', class: 'source_code', intentional: true }] },
    config: { require_changes: true }, commitPolicy: 'never', reviewPolicy: 'off',
    instructionService: new InstructionService({ projectRoot: cwd }),
  });

  assert.equal(result.verification.reason, 'no_verifier', 'the gate still finds no runnable verifier itself');
  const available = result.verification.availableRungs || [];
  assert.ok(available.length > 0, 'but it must carry the rungs the ladder resolved');
  assert.ok(
    available.some((r) => r.command === 'cd pkg && npm test' && /CLAUDE\.md:\d+/.test(r.source || '')),
    `the declared command must be present with its source, got ${JSON.stringify(available)}`,
  );
  assert.equal(result.verification.resolvedFrom, 'declared');
});

// Merged from tests/completion-audit-prose-authority.test.js (a
// ≥ 80 % surface pair).
const proseVerificationGate = { name: 'verification', pass: true, notApplicable: false };
const proseOptions = { hasUnfinishedTodo: false, ownsTrackedSourceChanges: true, readEvidenceCount: 0 };

function proseFailingAudit(unproven) {
  return { ok: false, applicable: true, met: [], unproven };
}

for (const kind of ['sentence', 'bullet']) {
  test(`${kind}-derived unproven requirements are advisory at terminal finalization`, () => {
    const audit = proseFailingAudit([{
      verdict: 'not_done',
      requirement: { id: `req-${kind}`, kind, text: 'Context presented as a requirement' },
    }]);
    const gate = buildCompletionAuditGate(audit, proseVerificationGate, proseOptions);

    assert.equal(gate.pass, true);
    assert.equal(gate.notApplicable, true);
    assert.equal(gate.detail, 'unproven prose-derived requirements');
    assert.equal(gate.evidence, audit);
    assert.equal(
      deriveRunOutcome({ streamStatus: 'idle', completionAuditGate: gate }),
      'delivered_unverified',
    );
  });
}

test('a mixed prose and non-prose unproven set still blocks', () => {
  const gate = buildCompletionAuditGate(proseFailingAudit([
    { verdict: 'not_done', requirement: { id: 'req-prose', kind: 'sentence', text: 'Context' } },
    { verdict: 'not_done', requirement: { id: 'req-strong', kind: 'explicit', text: 'Explicit obligation' } },
  ]), proseVerificationGate, proseOptions);

  assert.equal(gate.pass, false);
  assert.equal(gate.notApplicable, undefined);
});

test('an unfinished model-authored todo remains an unconditional blocker', () => {
  const audit = proseFailingAudit([{
    verdict: 'not_done',
    requirement: { id: 'todo-1', kind: 'sentence', fromTodo: true, text: 'Finish it' },
  }]);
  const gate = buildCompletionAuditGate(audit, proseVerificationGate, {
    ...proseOptions,
    hasUnfinishedTodo: true,
  });

  assert.equal(gate.pass, false);
  assert.equal(gate.detail, 'unproven requirements');
});

test('prose cannot erase an unresolved execution failure', () => {
  const audit = proseFailingAudit([{
    verdict: 'not_done',
    requirement: { id: 'req-failed-tool', kind: 'sentence', text: 'Exercise the tool' },
  }]);
  const gate = buildCompletionAuditGate(audit, {
    name: 'verification',
    pass: true,
    notApplicable: false,
    unverified: true,
    outcome: 'delivered_unverified',
  }, {
    ...proseOptions,
    hasUnresolvedExecutionFailure: true,
  });

  assert.equal(gate.pass, false);
  assert.equal(gate.notApplicable, undefined);
  assert.equal(gate.detail, 'unproven requirements');
});

test('fresh final verification supersedes an earlier failed test before prose becomes advisory', async () => {
  const evidenceLedger = new EvidenceLedger();
  evidenceLedger.recordTool(
    { name: 'run_shell', input: { command: 'npm test' }, ok: false },
    { exitCode: 1, error: 'expected red phase' },
  );
  const audit = proseFailingAudit([{
    verdict: 'not_done',
    requirement: { id: 'req-after-red', kind: 'sentence', text: 'Complete the verified change' },
  }]);
  const result = await finalizeRun({
    changedFiles: ['a.js'],
    agentOwnedFiles: ['a.js'],
    config: { require_changes: true },
    commitPolicy: 'never',
    reviewPolicy: 'off',
    auditResult: audit,
    evidenceLedger,
    ownsTrackedSourceChanges: true,
    verificationRunner: async ({ cwd }) => ({
      required: true,
      status: 'passed',
      reason: 'passed',
      planId: 'plan-final-pass',
      workspaceRevision: 0,
      checks: [{
        checkId: 'check-final-pass',
        requirementIds: ['req_test'],
        projectRoot: path.resolve(cwd),
        command: 'npm test',
        exitCode: 0,
        resultRef: 'result-final-pass',
        status: 'passed',
        outputDigest: '0'.repeat(64),
        timestamp: '2026-08-13T20:00:00.000Z',
        signal: null,
        timedOut: false,
        truncated: false,
      }],
    }),
  });

  const gate = result.gates.find((entry) => entry.name === 'completion_audit');
  assert.equal(result.success, true);
  assert.equal(gate.pass, true);
  assert.equal(gate.notApplicable, true);
});
