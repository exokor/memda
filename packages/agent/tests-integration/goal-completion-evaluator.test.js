'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fixture = require('../tests/fixtures/durable-goal-false-complete.json');
const { deriveCodingOutcome } = require('../coding/coding-run-controller');
const { parseObjectiveContract, createObjectiveContractForRequest } = require('../coding/goal/objective-contract');
const { createArtifactManifest } = require('../coding/goal/artifact-manifest');
const { produceArtifactChecks } = require('../coding/goal/artifact-check-producer');
const { ArtifactAuthority } = require('../lib/artifact-authority');
const { signLocalWitness, verifyLocalWitness } = require('../lib/goal-local-witness');
const { EvidenceLedger } = require('../coding/goal/evidence-ledger');
const {
  GoalStatus,
  GoalPhase,
  GoalEvent,
  AttemptStopKind,
  VerificationStatus,
  GoalVerdictAction,
  BlockerCode,
  GOAL_STATUS_TRANSITIONS,
  createGoalState,
  createAttemptResult,
  createVerificationResult,
  createBlocker,
  createGoalVerdict,
  isGoalStatusTransitionAllowed,
  assertGoalStatusTransitionAllowed,
  getGoalStateTransition,
} = require('../coding/goal/goal-state');
const {
  CompletionEvaluator,
  evaluateGoalCompletion,
} = require('../coding/goal/completion-evaluator');

function completeContract(overrides = {}) {
  return parseObjectiveContract({
    contractVersion: 1,
    objectiveText: 'Update app.js and run npm test.',
    mode: 'mutation',
    requirements: [
      {
        requirementId: 'req_artifact',
        text: 'Update app.js',
        source: 'user',
        sourceSpan: { start: 0, end: 13 },
        kind: 'deliverable',
        proofPolicy: 'artifact',
      },
      {
        requirementId: 'req_test',
        text: 'run npm test',
        source: 'user',
        sourceSpan: { start: 18, end: 30 },
        kind: 'verification',
        proofPolicy: 'runtime_check',
      },
    ],
    residualText: [],
    explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req_test' }],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
    ...overrides,
  });
}

function attempt(overrides = {}) {
  return createAttemptResult({
    goalId: 'goal-1',
    attemptNo: 1,
    providerRunId: 'provider-run-1',
    stopKind: AttemptStopKind.NO_TOOL_ANSWER,
    candidateAnswer: { text: 'Done and verified.', transcriptRef: 'transcript:1' },
    toolEvents: [],
    changedFiles: ['app.js'],
    usage: { inputTokens: 1, outputTokens: 1, costUsd: 0.01 },
    modelTodos: [{ text: 'Everything', status: 'completed' }],
    modelTransitionProposal: 'complete',
    modelBlockerText: null,
    ...overrides,
  });
}

function currentEvidence(revision = 7) {
  return [
    {
      evidenceId: 'e-artifact',
      kind: 'artifact',
      authority: 'authoritative',
      requirementIds: ['req_artifact'],
      workspaceRevision: revision,
      result: 'observed',
    },
    {
      evidenceId: 'e-test',
      kind: 'runtime_check',
      authority: 'authoritative',
      requirementIds: ['req_test'],
      workspaceRevision: revision,
      result: 'passed',
    },
  ];
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function durableVerificationCheck(raw = {}) {
  const exitCode = raw.exitCode ?? 0;
  const status = raw.status || (exitCode === 0 ? VerificationStatus.PASSED : VerificationStatus.FAILED);
  return {
    checkId: raw.checkId || 'check_1',
    ...raw,
    exitCode,
    status,
    outputDigest: raw.outputDigest || sha256(`verification-output:${raw.resultRef || ''}`),
    timestamp: raw.timestamp || '2026-08-11T18:00:00.000Z',
    signal: raw.signal ?? null,
    timedOut: raw.timedOut ?? false,
    truncated: raw.truncated ?? false,
  };
}

function durableEvidence(records, {
  goalId = 'goal-1',
  contract = completeContract(),
} = {}) {
  return {
    goalId,
    records: records.map((record, index) => {
      const sourceEventId = `test-source:${record.evidenceId}:${index}`;
      const attemptNo = 1;
      return {
        ...record,
        goalId,
        attemptNo,
        sourceEventId,
        digest: sha256(JSON.stringify(record)),
        transcriptRef: `transcript:test#${index}`,
        subject: {
          provenance: {
            source: 'attempt_runtime_event',
            goalId,
            attemptNo,
            providerRunId: 'provider-run-test',
            sourceEventId,
            sourceDigest: sha256(JSON.stringify({ sourceEventId, record })),
            contractVersion: contract.contractVersion,
            objectiveHash: contract.objectiveHash,
          },
        },
      };
    }),
  };
}

function passedVerification(revision = 7) {
  return createVerificationResult({
    required: true,
    status: VerificationStatus.PASSED,
    reason: 'passed',
    planId: 'plan-1',
    workspaceRevision: revision,
    checks: [durableVerificationCheck({
      requirementIds: ['req_test'],
      projectRoot: path.join('/tmp', 'fixture-project'),
      command: 'npm test',
      exitCode: 0,
      resultRef: 'result:1',
    })],
  });
}

function passingFacts() {
  return {
    acceptanceValidators: { passed: true },
    ownershipGate: { passed: true },
    reviewGate: { required: false, passed: false },
    pendingApprovalIds: [],
    pendingUserInputIds: [],
  };
}

function signedEditEvent({ authority, contract, attemptNo, providerRunId, root, filePath = 'sum.js', toolCallId = 'call-1', goalId = 'goal-1', before = { exists: true, digest: 'a'.repeat(64) }, after = { exists: true, digest: 'b'.repeat(64) } }) {
  const localWitness = signLocalWitness({
    schemaVersion: 1,
    purpose: 'memda.goal.local-witness.v1',
    goalId,
    contractVersion: contract.contractVersion,
    objectiveHash: contract.objectiveHash,
    attemptNo,
    providerRunId,
    toolCallId,
    projectRoot: root,
    path: filePath,
    operation: 'modify',
    before,
    after,
  }, { authority });
  return {
    sourceEventId: `${providerRunId}:step:0:turn:0:call:0`,
    type: 'tool_pair',
    toolCallId,
    toolName: 'edit_file',
    input: { file_path: filePath },
    result: { edited: true, path: path.join(root, filePath), localWitness },
  };
}

function localMutationContract(paths = ['a.js', 'b.js']) {
  const objectiveText = `Fix ${paths.join(' and ')} and run npm test.`;
  return parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [
      { requirementId: 'req_files', text: `Fix ${paths.join(' and ')}`, source: 'user', sourceSpan: { start: 0, end: objectiveText.indexOf(' and run') }, kind: 'deliverable', proofPolicy: 'artifact' },
      { requirementId: 'req_test', text: 'run npm test', source: 'user', sourceSpan: { start: objectiveText.indexOf('run npm test'), end: objectiveText.indexOf('run npm test') + 'run npm test'.length }, kind: 'verification', proofPolicy: 'runtime_check' },
    ],
    residualText: [], explicitVerificationCommands: [{ command: 'npm test', cwdHint: null, requirementId: 'req_test' }],
    createdFrom: { sessionId: 'session-1', runtimeTurnId: 'turn-1', inputId: 'input-1' },
  });
}

function signedMutationEvent({ authority, contract, root, filePath, before, after, attemptNo = 1, providerRunId = 'provider-run-1', toolCallId, goalId = 'goal-1' }) {
  const localWitness = signLocalWitness({
    schemaVersion: 1, purpose: 'memda.goal.local-witness.v1', goalId,
    contractVersion: contract.contractVersion, objectiveHash: contract.objectiveHash,
    attemptNo, providerRunId, toolCallId, projectRoot: root, path: filePath,
    operation: before.exists ? (after.exists ? 'modify' : 'delete') : 'create', before, after,
  }, { authority });
  const toolName = !before.exists ? 'write_file' : (after.exists ? 'edit_file' : 'delete_file');
  const result = !before.exists ? { written: true, path: path.join(root, filePath), localWitness }
    : (after.exists ? { edited: true, path: path.join(root, filePath), localWitness } : { deleted: true, path: path.join(root, filePath), localWitness });
  return { type: 'tool_pair', sourceEventId: `${providerRunId}:event:${toolCallId}`, toolCallId, toolName, input: { file_path: filePath }, result };
}

function signedReadEvent({ authority, contract, root, filePath, toolCallId, sourceEventId = `read:${toolCallId}` }) {
  const state = { exists: true, digest: sha256(fs.readFileSync(path.join(root, filePath))) };
  const localWitness = signLocalWitness({
    schemaVersion: 1, purpose: 'memda.goal.local-witness.v1', goalId: 'goal-1',
    contractVersion: contract.contractVersion, objectiveHash: contract.objectiveHash,
    attemptNo: 1, providerRunId: 'provider-run-1', toolCallId, projectRoot: root,
    path: filePath, operation: 'read', before: state, after: state,
  }, { authority });
  return {
    type: 'tool_pair', sourceEventId, toolCallId, toolName: 'read_file', input: { file_path: filePath },
    result: { content: 'observed locally', truncated: false, path: path.join(root, filePath), localWitness },
  };
}

test('host binder binds a valid native edit witness for the default Fix sum.js contract', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-host-proof-binder-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const authority = new ArtifactAuthority({ authorityEpoch: 'test-authority-epoch' });
  const contract = createObjectiveContractForRequest({
    objectiveText: 'Fix sum.js to add numbers and run npm test.',
    sessionId: 'session-1',
    runtimeTurnId: 'turn-1',
  });
  const oldContent = 'old sum implementation';
  const newContent = 'updated sum implementation';
  fs.writeFileSync(path.join(root, 'sum.js'), oldContent);
  const before = { exists: true, digest: sha256(oldContent) };
  const after = { exists: true, digest: sha256(newContent) };
  fs.writeFileSync(path.join(root, 'sum.js'), newContent);
  const currentAttempt = attempt({
    goalId: 'goal-1', attemptNo: 1, providerRunId: 'provider-run-1',
    toolEvents: [signedEditEvent({ authority, contract, attemptNo: 1, providerRunId: 'provider-run-1', root, before, after })],
  });
  const signedEvent = currentAttempt.toolEvents[0];
  assert.equal(signedEvent.type, 'tool_pair');
  assert.equal(verifyLocalWitness(signedEvent.result.localWitness, { authority, context: {
    goalId: currentAttempt.goalId, contractVersion: contract.contractVersion, objectiveHash: contract.objectiveHash,
    attemptNo: currentAttempt.attemptNo, providerRunId: currentAttempt.providerRunId,
    toolCallId: signedEvent.toolCallId, projectRoot: root, path: 'sum.js',
  } }).ok, true);
  const { bindHostLocalProof } = require('../coding/goal/host-proof-binder');
  const result = await bindHostLocalProof({
    attempt: currentAttempt,
    contract,
    workspaceRevision: 7,
    cwd: root,
  }, { authority });

  assert.equal(result.records.length, 1, JSON.stringify({ diagnostics: result.diagnostics, witnesses: result.witnessRecords.length }));
  assert.equal(result.witnessRecords.length, 1);
  assert.equal(result.witnessRecords[0].workspaceRevision, 7);
  assert.equal(result.witnessRecords[0].subject.localWitness.signature.length, 88);
  assert.equal(result.witnessRecords[0].subject.provenance.sourceEventId, result.witnessRecords[0].sourceEventId);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.records[0].kind, 'artifact');
  assert.equal(result.records[0].authority, 'authoritative');
  assert.deepEqual(result.records[0].requirementIds, [contract.requirements[0].requirementId]);
  assert.deepEqual(result.records[0].subject.hostLocalProof.targets.map((target) => target.path), ['sum.js']);
  const verdict = evaluateGoalCompletion(evaluable({
    contract,
    durableEvidence: { goalId: 'goal-1', records: result.records },
    revision: 7,
    attempt: currentAttempt,
    verification: passedVerification(7),
  }));
  assert.equal(verdict.action, GoalVerdictAction.COMPLETE);
});

test('host binder reuses only a current prior target witness to complete a multi-target requirement', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-host-proof-lineage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const authority = new ArtifactAuthority({ authorityEpoch: 'test-lineage-epoch' });
  const contract = localMutationContract();
  const oldA = 'old a'; const newA = 'new a'; const oldB = 'old b'; const newB = 'new b';
  const before = { exists: true, digest: sha256(oldA) };
  const afterA = { exists: true, digest: sha256(newA) };
  const afterB = { exists: true, digest: sha256(newB) };
  fs.writeFileSync(path.join(root, 'a.js'), oldA);
  fs.writeFileSync(path.join(root, 'b.js'), oldB);
  fs.writeFileSync(path.join(root, 'a.js'), newA);
  const firstAttempt = attempt({ toolEvents: [signedMutationEvent({ authority, contract, root, filePath: 'a.js', before, after: afterA, toolCallId: 'call-a' })] });
  const first = await require('../coding/goal/host-proof-binder').bindHostLocalProof({
    attempt: firstAttempt, contract, workspaceRevision: 7, cwd: root,
  }, { authority });
  assert.equal(first.records.length, 0);
  assert.equal(first.witnessRecords.length, 1, JSON.stringify({ diagnostics: first.diagnostics }));

  const secondAttempt = attempt({ attemptNo: 2, providerRunId: 'provider-run-2', toolEvents: [signedMutationEvent({
    authority, contract, root, filePath: 'b.js', before: { exists: true, digest: sha256(oldB) }, after: afterB,
    attemptNo: 2, providerRunId: 'provider-run-2', toolCallId: 'call-b',
  })] });
  fs.writeFileSync(path.join(root, 'b.js'), newB);
  const completed = await require('../coding/goal/host-proof-binder').bindHostLocalProof({
    attempt: secondAttempt, contract, workspaceRevision: 8, cwd: root,
    acceptedWitnesses: [{ record: { ...first.witnessRecords[0], createdAtMs: 1_791_099_904_000 }, attempt: firstAttempt }],
  }, { authority });
  assert.equal(completed.records.length, 1);
  assert.equal(completed.witnessRecords.length, 1);
  assert.deepEqual(completed.records[0].subject.hostLocalProof.targets.map(({ path: target }) => target), ['a.js', 'b.js']);
  const verdict = evaluateGoalCompletion(evaluable({
    contract,
    evidence: [
      { evidenceId: 'e-runtime', kind: 'runtime_check', authority: 'authoritative', requirementIds: ['req_test'], workspaceRevision: 8, result: 'passed' },
    ],
    durableEvidence: { goalId: 'goal-1', records: completed.records },
    revision: 8,
    attempt: secondAttempt,
    verification: passedVerification(8),
  }));
  assert.notEqual(verdict.action, GoalVerdictAction.COMPLETE);
  assert.equal(verdict.requirementVerdicts.find((item) => item.requirementId === 'req_files').verdict, 'satisfied');

  fs.writeFileSync(path.join(root, 'a.js'), 'changed after accepted proof');
  const stale = await require('../coding/goal/host-proof-binder').bindHostLocalProof({
    attempt: secondAttempt, contract, workspaceRevision: 8, cwd: root,
    acceptedWitnesses: [{ record: first.witnessRecords[0], attempt: firstAttempt }],
  }, { authority });
  assert.equal(stale.records.length, 0);

  fs.writeFileSync(path.join(root, 'a.js'), newA);
  const foreignAttempt = attempt({ goalId: 'other-goal', toolEvents: [signedMutationEvent({
    authority, contract, root, filePath: 'a.js', before, after: afterA,
    toolCallId: 'foreign-call', goalId: 'other-goal',
  })] });
  const foreignPartial = await require('../coding/goal/host-proof-binder').bindHostLocalProof({
    attempt: foreignAttempt, contract, workspaceRevision: 7, cwd: root,
  }, { authority });
  assert.equal(foreignPartial.witnessRecords.length, 1);
  const crossGoal = await require('../coding/goal/host-proof-binder').bindHostLocalProof({
    attempt: secondAttempt, contract, workspaceRevision: 8, cwd: root,
    acceptedWitnesses: [{ record: foreignPartial.witnessRecords[0], attempt: foreignAttempt }],
  }, { authority });
  assert.equal(crossGoal.records.length, 0);

  const conflicting = attempt({ toolEvents: [
    signedMutationEvent({ authority, contract, root, filePath: 'a.js', before, after: afterA, toolCallId: 'conflict-a' }),
    signedMutationEvent({ authority, contract, root, filePath: 'a.js', before, after: afterA, toolCallId: 'conflict-b' }),
  ].map((event) => ({ ...event, sourceEventId: 'same-source-event' })) });
  const conflictResult = await require('../coding/goal/host-proof-binder').bindHostLocalProof({
    attempt: conflicting, contract, workspaceRevision: 9, cwd: root,
  }, { authority });
  assert.deepEqual(conflictResult.records, []);
  assert.ok(conflictResult.diagnostics.some((item) => item.reason === 'conflicting_source_event'));
});

test('host binder rejects an oversized malformed competing receipt without persisting either candidate', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'goal-host-proof-bad-receipt-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const authority = new ArtifactAuthority({ authorityEpoch: 'test-bad-receipt-epoch' });
  const contract = createObjectiveContractForRequest({ objectiveText: 'Fix sum.js to add numbers and run npm test.', sessionId: 's', runtimeTurnId: 't' });
  const event = signedEditEvent({ authority, contract, attemptNo: 1, providerRunId: 'provider-run-1', root });
  event.result = {
    path: event.result.path,
    result: { edited: true, path: event.result.path, localWitness: event.result.localWitness },
    localWitness: { signature: 'x'.repeat(9_000) },
  };
  const result = await require('../coding/goal/host-proof-binder').bindHostLocalProof({
    attempt: attempt({ toolEvents: [event] }), contract, workspaceRevision: 7, cwd: root,
  }, { authority, readState: async () => ({ exists: true, digest: 'b'.repeat(64) }) });
  assert.deepEqual(result.records, []);
  assert.deepEqual(result.witnessRecords, []);
});

test('host binder selects deterministically among repeated reads and ignores another directory basename', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-host-proof-read-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'other'));
  fs.writeFileSync(path.join(root, 'src', 'file.js'), 'target contents');
  fs.writeFileSync(path.join(root, 'other', 'file.js'), 'different contents');
  const authority = new ArtifactAuthority({ authorityEpoch: 'test-read-epoch' });
  const objectiveText = 'Read src/file.js';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'read_only',
    requirements: [{ requirementId: 'req_read', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'behavior', proofPolicy: 'read_evidence' }],
    residualText: [], explicitVerificationCommands: [], createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const first = signedReadEvent({ authority, contract, root, filePath: 'src/file.js', toolCallId: 'read-a', sourceEventId: 'event-a' });
  const second = signedReadEvent({ authority, contract, root, filePath: 'src/file.js', toolCallId: 'read-b', sourceEventId: 'event-b' });
  const other = signedReadEvent({ authority, contract, root, filePath: 'other/file.js', toolCallId: 'read-other' });
  const bind = async (toolEvents) => require('../coding/goal/host-proof-binder').bindHostLocalProof({
    attempt: attempt({ toolEvents }), contract, workspaceRevision: 9, cwd: root,
  }, { authority });
  const forward = await bind([first, second, other]);
  const reversed = await bind([other, second, first]);
  assert.equal(forward.records.length, 1);
  assert.equal(forward.records[0].kind, 'read_evidence');
  assert.equal(forward.records[0].subject.hostLocalProof.targets[0].path, 'src/file.js');
  assert.deepEqual(forward.records, reversed.records);
  assert.equal(forward.witnessRecords.length, 2);
  const unrelatedOnly = await bind([other]);
  assert.deepEqual(unrelatedOnly.records, []);
  assert.deepEqual(unrelatedOnly.witnessRecords, []);
});

test('host binder reuses sixteen persisted witnesses from one prior attempt without new tools', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-host-proof-sixteen-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const paths = Array.from({ length: 16 }, (_, index) => `src/file-${String(index).padStart(2, '0')}.js`);
  fs.mkdirSync(path.join(root, 'src'));
  const authority = new ArtifactAuthority({ authorityEpoch: 'test-sixteen-epoch' });
  const contract = localMutationContract(paths);
  const events = paths.map((filePath, index) => {
    const oldContent = `old-${index}`;
    const newContent = `new-${index}`;
    fs.writeFileSync(path.join(root, filePath), oldContent);
    const before = { exists: true, digest: sha256(oldContent) };
    const after = { exists: true, digest: sha256(newContent) };
    fs.writeFileSync(path.join(root, filePath), newContent);
    return signedMutationEvent({ authority, contract, root, filePath, before, after, toolCallId: `call-${index}` });
  });
  const priorAttempt = attempt({ toolEvents: events });
  const bind = require('../coding/goal/host-proof-binder').bindHostLocalProof;
  const prior = await bind({ attempt: priorAttempt, contract, workspaceRevision: 11, cwd: root }, { authority });
  assert.equal(prior.witnessRecords.length, 16);
  const resumedAttempt = attempt({ attemptNo: 2, providerRunId: 'provider-run-2', toolEvents: [] });
  const resumed = await bind({
    attempt: resumedAttempt, contract, workspaceRevision: 12, cwd: root,
    acceptedWitnesses: prior.witnessRecords.map((record) => ({ record: { ...record, createdAtMs: 1_791_099_904_000 }, attempt: priorAttempt })),
  }, { authority });
  assert.deepEqual(resumedAttempt.toolEvents, []);
  assert.equal(resumed.records.length, 1);
  assert.equal(resumed.records[0].workspaceRevision, 12);
  assert.equal(resumed.records[0].subject.hostLocalProof.targets.length, 16);
});

test('host witness observations use revision-scoped source IDs and remain ledger-idempotent', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'goal-host-proof-revision-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const oldContent = 'before unrelated revision';
  const currentContent = 'native operation result';
  fs.writeFileSync(path.join(root, 'sum.js'), oldContent);
  const before = { exists: true, digest: sha256(oldContent) };
  const after = { exists: true, digest: sha256(currentContent) };
  fs.writeFileSync(path.join(root, 'sum.js'), currentContent);
  const authority = new ArtifactAuthority({ authorityEpoch: 'test-revision-epoch' });
  const contract = createObjectiveContractForRequest({ objectiveText: 'Fix sum.js to add numbers and run npm test.', sessionId: 's', runtimeTurnId: 't' });
  const currentAttempt = attempt({ toolEvents: [signedEditEvent({
    authority, contract, attemptNo: 1, providerRunId: 'provider-run-1', root, before, after,
  })] });
  const bind = require('../coding/goal/host-proof-binder').bindHostLocalProof;
  const atSeven = await bind({ attempt: currentAttempt, contract, workspaceRevision: 7, cwd: root }, { authority });
  const atEight = await bind({ attempt: currentAttempt, contract, workspaceRevision: 8, cwd: root }, { authority });
  const atEightAgain = await bind({ attempt: currentAttempt, contract, workspaceRevision: 8, cwd: root }, { authority });
  assert.equal(atSeven.witnessRecords.length, 1);
  assert.equal(atEight.witnessRecords.length, 1);
  assert.notEqual(atSeven.witnessRecords[0].sourceEventId, atEight.witnessRecords[0].sourceEventId);
  assert.deepEqual(atEightAgain.witnessRecords, atEight.witnessRecords);
  const ledger = new EvidenceLedger();
  assert.deepEqual(ledger.appendAll([...atSeven.witnessRecords, ...atEight.witnessRecords]).map(({ status }) => status), ['inserted', 'inserted']);
  assert.equal(ledger.append(atEightAgain.witnessRecords[0]).status, 'duplicate');
  assert.equal(ledger.snapshot().length, 2);
});

function evaluable(overrides = {}) {
  const goal = overrides.goal || createGoalState({
    goalId: 'goal-1',
    status: GoalStatus.ACTIVE,
    phase: GoalPhase.EVALUATING,
    contractVersion: 1,
    version: 3,
  });
  const contract = overrides.contract || completeContract();
  const records = Object.prototype.hasOwnProperty.call(overrides, 'evidence')
    ? overrides.evidence
    : currentEvidence();
  const envelope = Object.prototype.hasOwnProperty.call(overrides, 'durableEvidence')
    ? overrides.durableEvidence
    : durableEvidence(records, { goalId: goal.goalId, contract });
  const rest = { ...overrides };
  delete rest.evidence;
  delete rest.durableEvidence;
  return {
    goal,
    contract,
    durableEvidence: envelope,
    revision: 7,
    attempt: attempt(),
    verification: passedVerification(),
    finalizationFacts: passingFacts(),
    blockers: [],
    ...rest,
  };
}

test('current not_run/not_required is neutral only for authoritative not-required artifact applicability', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'completion-neutral-plan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'plan.md'), '# Plan\n\n## Rollback\nUndo.\n\n## Monitoring\nWatch.\n\n## Owner\nPlatform.\n');
  const objectiveText = 'Create plan.md with Rollback, Monitoring, and Owner sections.';
  const contract = parseObjectiveContract({
    contractVersion: 1, objectiveText, mode: 'mutation',
    requirements: [{ requirementId: 'req_artifact', text: objectiveText, source: 'user', sourceSpan: { start: 0, end: objectiveText.length }, kind: 'deliverable', proofPolicy: 'artifact' }],
    residualText: [], explicitVerificationCommands: [], createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const artifactManifest = await produceArtifactChecks({
    cwd: root, contract, workspaceRevision: 7,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 7, artifacts: [{ path: 'plan.md', class: 'plan', intentional: true }] }),
  });
  const neutral = createVerificationResult({
    required: false, status: 'not_run', reason: 'not_required', planId: 'plan-neutral', workspaceRevision: 7, checks: [],
  });
  const input = evaluable({
    contract,
    evidence: [{ evidenceId: 'e-artifact', kind: 'artifact', authority: 'authoritative', requirementIds: ['req_artifact'], workspaceRevision: 7, result: 'observed' }],
    attempt: attempt({ changedFiles: ['plan.md'], artifacts: artifactManifest.artifacts }),
    artifactManifest,
    verification: neutral,
  });
  const planVerdict = evaluateGoalCompletion(input);
  assert.equal(planVerdict.action, GoalVerdictAction.COMPLETE);
  assert.equal(planVerdict.needsVerification, false);

  const sourceVerdict = evaluateGoalCompletion({
    ...input,
    artifactManifest: createArtifactManifest({ cwd: root, workspaceRevision: 7, artifacts: [{ path: 'app.js', class: 'source_code', intentional: true }] }),
  });
  assert.notEqual(sourceVerdict.action, GoalVerdictAction.COMPLETE);
  assert.equal(sourceVerdict.needsVerification, true);
});

test('an unmet requirement is prevented from completing by both the truth floor and goal evaluator', () => {
  const legacy = deriveCodingOutcome(fixture.legacyRunResult, {
    prompt: fixture.objective.objectiveText,
  });
  assert.equal(legacy.status, 'completed_with_changes');
  assert.equal(legacy.reason, 'changed_unverified');
  assert.equal(legacy.verified, false);

  const contract = parseObjectiveContract(fixture.objective);
  const verdict = evaluateGoalCompletion({
    goal: createGoalState({
      goalId: fixture.attempt.goalId,
      status: GoalStatus.ACTIVE,
      phase: GoalPhase.EVALUATING,
      contractVersion: fixture.objective.contractVersion,
      version: 4,
    }),
    contract,
    durableEvidence: durableEvidence(fixture.evidence, {
      goalId: fixture.attempt.goalId,
      contract,
    }),
    revision: fixture.workspaceRevision,
    attempt: createAttemptResult(fixture.attempt),
    verification: createVerificationResult(fixture.verification),
    finalizationFacts: {
      acceptanceValidators: { passed: false },
      ownershipGate: { passed: true },
      reviewGate: { required: false, passed: false },
      pendingApprovalIds: [],
      pendingUserInputIds: [],
    },
    blockers: [],
  });

  assert.notEqual(verdict.action, GoalVerdictAction.COMPLETE);
  assert.equal(verdict.action, GoalVerdictAction.CONTINUE);
  assert.equal(verdict.needsVerification, true);
  assert.ok(verdict.requirementVerdicts.every((item) => item.verdict === 'unsatisfied'));
});

test('completion requires current authoritative evidence, current passed verification, and every finalization gate', () => {
  const verdict = new CompletionEvaluator().evaluate(evaluable());
  assert.equal(verdict.action, GoalVerdictAction.COMPLETE);
  assert.equal(verdict.reason, 'objective_proven_complete');
  assert.deepEqual(
    verdict.requirementVerdicts.map(({ requirementId, verdict: requirementVerdict }) => [requirementId, requirementVerdict]),
    [['req_artifact', 'satisfied'], ['req_test', 'satisfied']]
  );
});

test('read-only objectives can complete from current authoritative read evidence without a verifier', () => {
  const objectiveText = 'Explain the current retry behavior.';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'read_only',
    requirements: [{
      requirementId: 'req_explain_retry',
      text: 'Explain the current retry behavior',
      source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length - 1 },
      kind: 'behavior',
      proofPolicy: 'read_evidence',
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const verdict = evaluateGoalCompletion(evaluable({
    contract,
    evidence: [{
      evidenceId: 'e-read',
      kind: 'read_evidence',
      authority: 'authoritative',
      requirementIds: ['req_explain_retry'],
      workspaceRevision: 7,
      result: 'observed',
    }],
    verification: null,
  }));

  assert.equal(verdict.action, GoalVerdictAction.COMPLETE);
  assert.equal(verdict.needsVerification, false);
});

test('read-only runtime_check requirements still require current verification', () => {
  const objectiveText = 'Report the live service status.';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'read_only',
    requirements: [{
      requirementId: 'req_runtime_status',
      text: 'Report the live service status',
      source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length - 1 },
      kind: 'verification',
      proofPolicy: 'runtime_check',
    }],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const verdict = evaluateGoalCompletion(evaluable({
    contract,
    evidence: [{
      evidenceId: 'e-runtime-status',
      kind: 'runtime_check',
      authority: 'authoritative',
      requirementIds: ['req_runtime_status'],
      workspaceRevision: 7,
      result: 'passed',
    }],
    verification: null,
  }));

  assert.equal(verdict.action, GoalVerdictAction.CONTINUE);
  assert.equal(verdict.needsVerification, true);
});

test('allowed goal status transitions exactly match the durable state table', () => {
  const statuses = Object.values(GoalStatus);
  const expected = new Set([
    'none->active',
    'active->active',
    'active->paused',
    'active->blocked',
    'active->completed',
    'active->cancelled',
    'paused->active',
    'paused->cancelled',
    'blocked->active',
    'blocked->cancelled',
  ]);

  for (const from of [null, ...statuses]) {
    for (const to of statuses) {
      const key = `${from || 'none'}->${to}`;
      assert.equal(isGoalStatusTransitionAllowed(from, to), expected.has(key), key);
    }
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(GOAL_STATUS_TRANSITIONS).map(([key, values]) => [key, [...values]])),
    {
      none: ['active'],
      active: ['active', 'paused', 'blocked', 'completed', 'cancelled'],
      paused: ['active', 'cancelled'],
      blocked: ['active', 'cancelled'],
      completed: [],
      cancelled: [],
    }
  );
  assert.throws(() => assertGoalStatusTransitionAllowed(GoalStatus.COMPLETED, GoalStatus.ACTIVE), /not allowed/i);
  assert.throws(() => isGoalStatusTransitionAllowed('mystery', GoalStatus.ACTIVE), /unknown GoalStatus/i);
});

test('every status/phase/event combination follows the documented state machine', () => {
  const activeStates = Object.values(GoalPhase).map((phase) => ({ status: GoalStatus.ACTIVE, phase }));
  const states = [
    null,
    ...activeStates,
    { status: GoalStatus.PAUSED, phase: null },
    { status: GoalStatus.BLOCKED, phase: null },
    { status: GoalStatus.COMPLETED, phase: null },
    { status: GoalStatus.CANCELLED, phase: null },
  ];
  const key = (state, event) => `${state ? `${state.status}/${state.phase || '-'}` : 'none'}:${event}`;
  const expected = new Map([
    [key(null, GoalEvent.ADMIT), { status: GoalStatus.ACTIVE, phase: GoalPhase.IDLE }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.IDLE }, GoalEvent.ATTEMPT_STARTED), { status: GoalStatus.ACTIVE, phase: GoalPhase.RUNNING }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }, GoalEvent.ATTEMPT_STARTED), { status: GoalStatus.ACTIVE, phase: GoalPhase.RUNNING }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.RUNNING }, GoalEvent.ATTEMPT_FINISHED), { status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING }, GoalEvent.VERIFICATION_STARTED), { status: GoalStatus.ACTIVE, phase: GoalPhase.VERIFYING }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.VERIFYING }, GoalEvent.VERIFICATION_FINISHED), { status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING }, GoalEvent.CONTINUATION_SCHEDULED), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.WAITING_APPROVAL }, GoalEvent.APPROVAL_RESOLVED), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.WAITING_INPUT }, GoalEvent.INPUT_RECEIVED), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [key({ status: GoalStatus.ACTIVE, phase: GoalPhase.EVALUATING }, GoalEvent.COMPLETE), { status: GoalStatus.COMPLETED, phase: null }],
    [key({ status: GoalStatus.PAUSED, phase: null }, GoalEvent.RESUME), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [key({ status: GoalStatus.BLOCKED, phase: null }, GoalEvent.RESUME), { status: GoalStatus.ACTIVE, phase: GoalPhase.CONTINUING }],
    [key({ status: GoalStatus.PAUSED, phase: null }, GoalEvent.CANCEL), { status: GoalStatus.CANCELLED, phase: null }],
    [key({ status: GoalStatus.BLOCKED, phase: null }, GoalEvent.CANCEL), { status: GoalStatus.CANCELLED, phase: null }],
  ]);
  for (const state of activeStates) {
    expected.set(key(state, GoalEvent.APPROVAL_REQUIRED), { status: GoalStatus.ACTIVE, phase: GoalPhase.WAITING_APPROVAL });
    expected.set(key(state, GoalEvent.INPUT_REQUIRED), { status: GoalStatus.ACTIVE, phase: GoalPhase.WAITING_INPUT });
    expected.set(key(state, GoalEvent.PAUSE), { status: GoalStatus.PAUSED, phase: null });
    expected.set(key(state, GoalEvent.BLOCK), { status: GoalStatus.BLOCKED, phase: null });
    expected.set(key(state, GoalEvent.CANCEL), { status: GoalStatus.CANCELLED, phase: null });
  }

  for (const state of states) {
    for (const event of Object.values(GoalEvent)) {
      assert.deepEqual(getGoalStateTransition(state, event), expected.get(key(state, event)) || null, key(state, event));
    }
  }
  assert.throws(() => getGoalStateTransition(null, 'mystery'), /unknown GoalEvent/i);
});

test('result and blocker constructors reject unknown enum values at the boundary', () => {
  assert.throws(() => attempt({ stopKind: 'finished' }), /unknown AttemptStopKind/i);
  assert.throws(() => createVerificationResult({
    required: true,
    status: 'green',
    reason: 'passed',
    planId: 'p',
    workspaceRevision: 1,
    checks: [],
  }), /unknown VerificationStatus/i);
  assert.throws(() => createBlocker({ code: 'shrug', detail: 'unknown' }), /unknown BlockerCode/i);
  assert.throws(() => createGoalVerdict({ action: 'success', reason: 'claimed' }), /unknown GoalVerdictAction/i);
});

test('AttemptResult rejects prototype-pollution keys in serializable diagnostic payloads', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const hostile = JSON.parse(`{"${key}":{"polluted":true}}`);
    assert.throws(() => attempt({ toolEvents: [hostile] }), /unsafe.*key|prototype pollution/i, key);
    assert.throws(() => attempt({ modelTodos: [hostile] }), /unsafe.*key|prototype pollution/i, key);
  }
  assert.equal({}.polluted, undefined);
});

test('VerificationResult rejects contradictory status, reason, and check facts', () => {
  const check = durableVerificationCheck({
    requirementIds: ['req_test'],
    projectRoot: '/tmp/project',
    command: 'npm test',
    exitCode: 0,
    resultRef: 'result:1',
  });
  const make = (overrides) => createVerificationResult({
    required: true,
    status: VerificationStatus.NOT_RUN,
    reason: 'no_safe_verifier',
    planId: null,
    workspaceRevision: 7,
    checks: [],
    ...overrides,
  });

  assert.throws(() => make({ reason: 'not_required' }), /not_required|not-run reason/i);
  assert.throws(() => make({ status: VerificationStatus.PASSED, reason: 'passed', planId: 'p', checks: [] }), /passed.*check/i);
  assert.throws(() => make({ status: VerificationStatus.PASSED, reason: 'passed', planId: 'p', checks: [{ ...check, exitCode: 1 }] }), /passed.*exit/i);
  assert.throws(() => make({ status: VerificationStatus.PASSED, reason: 'passed', planId: 'p', checks: [{ ...check, exitCode: null }] }), /passed.*exit/i);
  assert.throws(() => make({ status: VerificationStatus.FAILED, reason: 'command_failed', planId: 'p', checks: [] }), /failed.*check/i);
  assert.throws(() => make({ status: VerificationStatus.FAILED, reason: 'command_failed', planId: 'p', checks: [check] }), /failed.*exit/i);
  assert.throws(() => make({
    status: VerificationStatus.FAILED,
    reason: 'passed',
    planId: 'p',
    checks: [{ ...check, exitCode: 1, status: VerificationStatus.FAILED }],
  }), /failed.*reason/i);
  assert.throws(() => make({ status: VerificationStatus.NOT_RUN, reason: 'command_failed' }), /not_run|not-run/i);
});

test('audit false, verification failures, stale evidence, residual text, prose, and todos cannot complete', () => {
  const variants = [
    {
      name: 'acceptance audit false',
      patch: { finalizationFacts: { ...passingFacts(), acceptanceValidators: { passed: false } } },
    },
    {
      name: 'required verification failed',
      patch: {
        verification: createVerificationResult({
          required: true,
          status: VerificationStatus.FAILED,
          reason: 'command_failed',
          planId: 'p',
          workspaceRevision: 7,
          checks: [durableVerificationCheck({ requirementIds: ['req_test'], projectRoot: '/tmp/p', command: 'npm test', exitCode: 1, resultRef: 'r' })],
        }),
      },
    },
    {
      name: 'required verification not run',
      patch: {
        verification: createVerificationResult({
          required: true,
          status: VerificationStatus.NOT_RUN,
          reason: 'no_safe_verifier',
          planId: null,
          workspaceRevision: 7,
          checks: [],
        }),
      },
    },
    {
      name: 'verification stale after edit',
      patch: { verification: passedVerification(6) },
    },
    {
      name: 'authoritative evidence stale after edit',
      patch: { evidence: currentEvidence(6) },
    },
    {
      name: 'authoritative evidence failed',
      patch: {
        evidence: currentEvidence().map((item) => item.requirementIds.includes('req_artifact')
          ? { ...item, result: 'failed' }
          : item),
      },
    },
    {
      name: 'imperative residual objective text remains',
      patch: { contract: completeContract({ residualText: ['and fix every remaining warning'] }) },
    },
    {
      name: 'candidate answer success claim has no evidence',
      patch: { evidence: [], attempt: attempt({ candidateAnswer: { text: 'Everything is complete.', transcriptRef: 't' } }) },
    },
    {
      name: 'completed model todos have no evidence',
      patch: { evidence: [], attempt: attempt({ modelTodos: [{ text: 'All requirements', status: 'completed' }] }) },
    },
  ];

  for (const variant of variants) {
    const verdict = evaluateGoalCompletion(evaluable(variant.patch));
    assert.notEqual(verdict.action, GoalVerdictAction.COMPLETE, variant.name);
  }
});

test('proof policies accept only matching authoritative evidence kinds', () => {
  const policies = [
    { proofPolicy: 'artifact', acceptedKind: 'artifact', result: 'observed' },
    { proofPolicy: 'read_evidence', acceptedKind: 'read_evidence', result: 'observed' },
    { proofPolicy: 'explicit_user_ack', acceptedKind: 'explicit_user_ack', result: 'observed' },
  ];
  for (const policy of policies) {
    const objectiveText = 'Document the current behavior.';
    const contract = parseObjectiveContract({
      contractVersion: 1,
      objectiveText,
      mode: 'read_only',
      requirements: [{
        requirementId: 'req_policy',
        text: 'Document the current behavior',
        source: 'user',
        sourceSpan: { start: 0, end: objectiveText.length - 1 },
        kind: 'deliverable',
        proofPolicy: policy.proofPolicy,
      }],
      residualText: [],
      explicitVerificationCommands: [],
      createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
    });
    const evidence = (kind) => [{
      evidenceId: `e-${kind}`,
      kind,
      authority: 'authoritative',
      requirementIds: ['req_policy'],
      workspaceRevision: 7,
      result: policy.result,
    }];

    assert.equal(evaluateGoalCompletion(evaluable({ contract, evidence: evidence(policy.acceptedKind), verification: null })).action, GoalVerdictAction.COMPLETE, policy.proofPolicy);
    assert.notEqual(evaluateGoalCompletion(evaluable({ contract, evidence: evidence('unrelated_fact'), verification: null })).action, GoalVerdictAction.COMPLETE, policy.proofPolicy);
  }
});

test('runtime_check requires passed evidence plus an exact bound command in the intended project scope', () => {
  const objectiveText = 'Update app.js and run npm test in packages/api.';
  const runtimeText = 'run npm test in packages/api';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [
      {
        requirementId: 'req_artifact',
        text: 'Update app.js',
        source: 'user',
        sourceSpan: { start: 0, end: 13 },
        kind: 'deliverable',
        proofPolicy: 'artifact',
      },
      {
        requirementId: 'req_runtime',
        text: runtimeText,
        source: 'user',
        sourceSpan: { start: objectiveText.indexOf(runtimeText), end: objectiveText.indexOf(runtimeText) + runtimeText.length },
        kind: 'verification',
        proofPolicy: 'runtime_check',
      },
    ],
    residualText: [],
    explicitVerificationCommands: [{ command: 'npm test', cwdHint: 'packages/api', requirementId: 'req_runtime' }],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const evidence = (runtimeResult = 'passed') => [
    {
      evidenceId: 'e-artifact',
      kind: 'artifact',
      authority: 'authoritative',
      requirementIds: ['req_artifact'],
      workspaceRevision: 7,
      result: 'observed',
    },
    {
      evidenceId: 'e-runtime',
      kind: 'runtime_check',
      authority: 'authoritative',
      requirementIds: ['req_runtime'],
      workspaceRevision: 7,
      result: runtimeResult,
    },
  ];
  const verification = ({ command = 'npm test', projectRoot = '/repo/packages/api', requirementIds = ['req_runtime'] } = {}) => createVerificationResult({
    required: true,
    status: VerificationStatus.PASSED,
    reason: 'passed',
    planId: 'p',
    workspaceRevision: 7,
    checks: [durableVerificationCheck({ requirementIds, projectRoot, command, exitCode: 0, resultRef: 'result:runtime' })],
  });

  assert.equal(evaluateGoalCompletion(evaluable({ contract, evidence: evidence(), verification: verification() })).action, GoalVerdictAction.COMPLETE);
  for (const variant of [
    { name: 'observed is not a runtime pass', evidence: evidence('observed'), verification: verification() },
    { name: 'unrelated command', evidence: evidence(), verification: verification({ command: 'true' }) },
    { name: 'unbound check', evidence: evidence(), verification: verification({ requirementIds: [] }) },
    { name: 'wrong project scope', evidence: evidence(), verification: verification({ projectRoot: '/repo/packages/other' }) },
  ]) {
    const result = evaluateGoalCompletion(evaluable({ contract, evidence: variant.evidence, verification: variant.verification }));
    assert.notEqual(result.action, GoalVerdictAction.COMPLETE, variant.name);
    assert.equal(result.requirementVerdicts.find((item) => item.requirementId === 'req_runtime').verdict, 'unsatisfied', variant.name);
  }
});

test('explicit verification commands are enforced independently of requirement proof policy', () => {
  const objectiveText = 'Update app.js.';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [{
      requirementId: 'req_artifact',
      text: 'Update app.js',
      source: 'user',
      sourceSpan: { start: 0, end: objectiveText.length - 1 },
      kind: 'deliverable',
      proofPolicy: 'artifact',
    }],
    residualText: [],
    explicitVerificationCommands: [{
      command: 'npm test',
      cwdHint: 'packages/api',
      requirementId: 'req_artifact',
    }],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const evidence = [{
    evidenceId: 'e-artifact',
    kind: 'artifact',
    authority: 'authoritative',
    requirementIds: ['req_artifact'],
    workspaceRevision: 7,
    result: 'observed',
  }];
  const verification = (command) => createVerificationResult({
    required: true,
    status: VerificationStatus.PASSED,
    reason: 'passed',
    planId: 'p',
    workspaceRevision: 7,
    checks: [durableVerificationCheck({
      requirementIds: ['req_artifact'],
      projectRoot: '/repo/packages/api',
      command,
      exitCode: 0,
      resultRef: `result:${command}`,
    })],
  });

  const unrelated = evaluateGoalCompletion(evaluable({
    contract,
    evidence,
    verification: verification('true'),
  }));
  assert.notEqual(unrelated.action, GoalVerdictAction.COMPLETE);
  assert.equal(unrelated.requirementVerdicts[0].reason, 'missing_current_bound_verification');
  assert.equal(unrelated.needsVerification, true);

  const exact = evaluateGoalCompletion(evaluable({
    contract,
    evidence,
    verification: verification('npm test'),
  }));
  assert.equal(exact.action, GoalVerdictAction.COMPLETE);
  assert.equal(exact.needsVerification, false);
});

test('finalization facts require explicit nested gate objects and booleans', () => {
  const invalidFacts = [
    {},
    { ...passingFacts(), acceptanceValidators: null },
    { ...passingFacts(), acceptanceValidators: Object.assign(new Date(0), { passed: true }) },
    { ...passingFacts(), acceptanceValidators: { passed: 'yes' } },
    { ...passingFacts(), ownershipGate: { passed: 1 } },
    { ...passingFacts(), reviewGate: { required: 'yes', passed: false } },
    { ...passingFacts(), reviewGate: { required: false, passed: 'no' } },
    { ...passingFacts(), pendingApprovalIds: [1] },
    { ...passingFacts(), pendingUserInputIds: [null] },
  ];

  for (const finalizationFacts of invalidFacts) {
    assert.throws(() => evaluateGoalCompletion(evaluable({ finalizationFacts })), /finalization|gate|boolean|pending/i);
  }
});

test('attempt facts must belong to the evaluated goal', () => {
  assert.throws(() => evaluateGoalCompletion(evaluable({
    attempt: attempt({ goalId: 'another-goal' }),
  })), /attempt.*goalId|goalId.*match/i);
});

test('pending waits and unresolved blockers take precedence over completion claims', () => {
  const approval = evaluateGoalCompletion(evaluable({
    finalizationFacts: { ...passingFacts(), pendingApprovalIds: ['approval-1'] },
  }));
  assert.equal(approval.action, GoalVerdictAction.WAIT_FOR_APPROVAL);

  const input = evaluateGoalCompletion(evaluable({
    finalizationFacts: { ...passingFacts(), pendingUserInputIds: ['input-1'] },
  }));
  assert.equal(input.action, GoalVerdictAction.WAIT_FOR_INPUT);

  const blocker = createBlocker({
    code: BlockerCode.PERMISSION_DENIED,
    detail: 'Write permission was explicitly denied.',
    recoveryActions: ['Grant write permission'],
  });
  const blocked = evaluateGoalCompletion(evaluable({ blockers: [blocker] }));
  assert.equal(blocked.action, GoalVerdictAction.BLOCK);
  assert.deepEqual(blocked.blocker, blocker);
});

test('an inactive or stale-contract goal cannot complete', () => {
  const paused = evaluateGoalCompletion(evaluable({
    goal: createGoalState({
      goalId: 'goal-1',
      status: GoalStatus.PAUSED,
      phase: null,
      contractVersion: 1,
      version: 4,
    }),
  }));
  assert.notEqual(paused.action, GoalVerdictAction.COMPLETE);

  const stale = evaluateGoalCompletion(evaluable({
    goal: createGoalState({
      goalId: 'goal-1',
      status: GoalStatus.ACTIVE,
      phase: GoalPhase.EVALUATING,
      contractVersion: 2,
      version: 4,
    }),
  }));
  assert.notEqual(stale.action, GoalVerdictAction.COMPLETE);

  const verifying = evaluateGoalCompletion(evaluable({
    goal: createGoalState({
      goalId: 'goal-1',
      status: GoalStatus.ACTIVE,
      phase: GoalPhase.VERIFYING,
      contractVersion: 1,
      version: 4,
    }),
  }));
  assert.notEqual(verifying.action, GoalVerdictAction.COMPLETE);
  assert.equal(verifying.reason, 'goal_not_evaluating');
});

test('evidence for a superseded requirement cannot satisfy its current steering replacement', () => {
  const objectiveText = 'Update legacy API.';
  const contract = parseObjectiveContract({
    contractVersion: 1,
    objectiveText,
    mode: 'mutation',
    requirements: [
      {
        requirementId: 'req_old',
        text: 'Update legacy API',
        source: 'user',
        sourceSpan: { start: 0, end: 17 },
        kind: 'deliverable',
        proofPolicy: 'artifact',
        status: 'superseded',
        supersededBy: 'req_new',
      },
      {
        requirementId: 'req_new',
        text: 'Document the public API',
        source: 'user_steering',
        sourceSpan: null,
        kind: 'deliverable',
        proofPolicy: 'artifact',
        status: 'current',
        supersededBy: null,
      },
    ],
    residualText: [],
    explicitVerificationCommands: [],
    createdFrom: { sessionId: 's', runtimeTurnId: 't', inputId: 'i' },
  });
  const verification = createVerificationResult({
    required: true,
    status: VerificationStatus.PASSED,
    reason: 'passed',
    planId: 'p',
    workspaceRevision: 7,
    checks: [durableVerificationCheck({
      requirementIds: ['req_new'],
      projectRoot: '/tmp/project',
      command: 'npm test',
      exitCode: 0,
      resultRef: 'result:replacement',
    })],
  });
  const result = evaluateGoalCompletion(evaluable({
    contract,
    evidence: [{
      evidenceId: 'e-old',
      kind: 'artifact',
      authority: 'authoritative',
      requirementIds: ['req_old'],
      workspaceRevision: 7,
      result: 'observed',
    }],
    verification,
  }));

  assert.equal(result.action, GoalVerdictAction.CONTINUE);
  assert.deepEqual(result.requirementVerdicts, [{
    requirementId: 'req_new',
    verdict: 'unsatisfied',
    reason: 'missing_current_authoritative_evidence',
    evidenceIds: [],
  }]);
});
